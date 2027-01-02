import { computed, nextTick, ref, watch } from 'vue'
import { config } from '../config'
import { clamp, formatTime } from '../utils/format'
import { buildLyricView } from '../utils/lrc'
import { loadLyric as loadLyricFile } from '../utils/lyricStore'
import { fetchPlaylist, normalizeSong, readCache, signatureOf } from '../utils/playlist'

/** 单曲遇到 error 时自动重试几次，超过再走歌单刷新/失败提示 */
const MAX_SONG_RETRY = 3
/** 连续几次兜底都失败就停手，交给用户选择（不自动切歌） */
const MAX_CONSECUTIVE_FAIL = 3
/** 两次「重新拉歌单」的最小间隔，防止来回打接口 */
const RESCUE_COOLDOWN = 20_000
/** 数据已经够播却不往前走，多久算真卡死 */
const STALL_TIMEOUT = 10_000
/** 还在加载/缓冲但完全没有新数据，多久才算卡住（下载有进展就一直等） */
const LOAD_STALL_TIMEOUT = 20_000
/** 健康巡检间隔 */
const HEALTH_INTERVAL = 3_000
/** 换源防抖：连点切歌只保留最后一首，避免一直 abort 请求把元素搞坏 */
const SOURCE_DEBOUNCE = 120

/**
 * 音乐播放器的状态机：歌单、歌词、进度、音量、键盘控制
 *
 * 换歌靠「重建 <audio> 元素 + autoplay」：
 * 元素一旦停在 ended / error / 断流状态，改 src 未必能拉回来，
 * 新建一个带 autoplay 的元素则一定是干净状态，播不播交给浏览器，
 * 不依赖 isPlaying 这个可能和元素真实状态对不上的影子值。
 *
 * 这里是单例：状态和元素都不挂在页面组件上，<audio> 住在 App 里的
 * <PlayerAudio>，所以切到别的页面音乐不会断。
 */
function createPlayer() {
  const audioRef = ref(null)

  const songs = ref([])
  const currentIndex = ref(0)
  const title = ref('')
  const artist = ref('')
  const cover = ref('')
  const src = ref('')
  /** 换源计数，模板当 key 用，保证每次换歌都是新元素 */
  const loadKey = ref(0)
  /** 新元素要不要带 autoplay：进站默认不播，等用户自己点 */
  const shouldAutoplay = ref(false)
  const lyricLines = ref([])
  /** 一屏能放几句歌词：音乐页量完面板高度后写进来，别写死 */
  const lyricWindow = ref(3)

  const isPlaying = ref(false)
  /** 用户是否主动播过：没播过就别在别的页面挂一条 mini 播放器 */
  const hasPlayed = ref(false)
  const currentTime = ref(0)
  const duration = ref(0)
  /** 拖动/方向键预览时的临时进度，null 表示跟随真实播放 */
  const seekPreview = ref(null)
  const volume = ref(0.7)
  const notice = ref('')
  /** 正在为播放加载/缓冲：大文件可能要等很久，期间不能当成卡死 */
  const loading = ref(false)
  /** 当前这首彻底加载失败：停下等用户决定重试还是下一首，不自动切歌 */
  const failed = ref(false)

  const devVisible = ref(false)
  const devInput = ref('')
  const playlistLoading = ref(true)
  /** 键盘快捷键只在音乐页生效：别在别的页面抢空格和方向键 */
  const shortcutsOn = ref(false)

  /** 用户是否希望播放（跨越切歌保留） */
  let wantPlay = false
  /** 组件是否还活着，卸载后异步回调都要停手 */
  let active = false
  let songRetry = 0
  let consecutiveFail = 0
  let lyricToken = 0
  /** 每次换歌自增，异步回调靠它判断「这事是不是已经过期」 */
  let loadSeq = 0
  let advanceTimer = null
  let healthTimer = null
  let sourceTimer = null

  /** 巡检用：想播却没动静的计时与补救次数 */
  let stallFrom = 0
  let stallFixes = 0
  let lastTickTime = -1
  /** 下载/加载进度跟踪：有进展就续命，没进展才判定加载卡住 */
  let lastActivityAt = 0
  let lastProgressBytes = -1
  let lastBufferedEnd = -1
  let lastRescueAt = 0
  let rescuing = false
  /** 同一次加载里 error 事件和 play() rejection 可能同时到，去一下重 */
  let errorHandledSeq = -1
  let errorHandledAt = 0

  /** 待生效的换源（防抖用） */
  let pendingSource = null

  /** 当前歌单的内容指纹：用来判断接口这次给回来的是不是同一份 */
  let playlistSig = ''
  /** 正在跑的那一趟歌单请求 */
  let playlistPromise = null

  const lyricView = computed(() =>
    buildLyricView(lyricLines.value, currentTime.value, lyricWindow.value),
  )

  /**
   * 当前正在唱的那一句，只取第一行（原文）。
   * 同一时间戳往往还有一行翻译，mini 播放器只有一行位置，放原文更合适。
   */
  const currentLyric = computed(() => lyricView.value.find((line) => line.active)?.text || '')

  /** 面板变高变矮时重算能放几句；取奇数，当前行才是正中间 */
  function setLyricWindow(count) {
    const next = Math.max(3, Math.min(15, Math.round(count) || 3))
    const odd = next % 2 === 0 ? next - 1 : next
    if (odd !== lyricWindow.value) lyricWindow.value = odd
  }
  const percent = computed(() => {
    if (!duration.value) return 0
    const base = seekPreview.value ?? currentTime.value
    return clamp((base / duration.value) * 100, 0, 100)
  })
  const currentText = computed(() => formatTime(seekPreview.value ?? currentTime.value))
  const durationText = computed(() => formatTime(duration.value))

  function schedule(fn, delay = 0) {
    if (advanceTimer) clearTimeout(advanceTimer)
    advanceTimer = setTimeout(() => {
      advanceTimer = null
      if (!active) return
      fn()
    }, delay)
  }

  function currentEl() {
    return audioRef.value
  }

  /** 当前已缓冲到第几秒，用来判断下载是否仍在前进 */
  function bufferedEnd(el) {
    try {
      const ranges = el.buffered
      if (!ranges?.length) return 0
      return ranges.end(ranges.length - 1)
    } catch {
      return 0
    }
  }

  /** 换源：改 key 让 Vue 重建元素，播不播由 wantPlay 决定 */
  function setSource(url) {
    src.value = url
    // 只有「用户想听」时新元素才带 autoplay，否则只加载元数据
    shouldAutoplay.value = wantPlay
    loading.value = wantPlay
    loadKey.value += 1
    const seq = ++loadSeq

    // 新元素从零开始下载：进度/卡死计时都重置
    stallFrom = 0
    lastTickTime = -1
    lastActivityAt = Date.now()
    lastProgressBytes = -1
    lastBufferedEnd = -1

    nextTick(() => {
      if (!active || seq !== loadSeq) return
      const el = currentEl()
      if (!el) return
      el.volume = clamp(Number(volume.value) || 0, 0, 1)
      if (wantPlay) play()
    })
  }

  /**
   * 连点切歌时，旧元素会被一次次 abort，浏览器容易把最后那个元素
   * 留在「在播但没数据」的状态。等手停下来再真正换源，只发一次请求。
   */
  function scheduleSource(url, lrc) {
    pendingSource = { url, lrc }
    if (sourceTimer) clearTimeout(sourceTimer)
    sourceTimer = setTimeout(() => {
      sourceTimer = null
      flushSource()
    }, SOURCE_DEBOUNCE)
  }

  function flushSource() {
    if (sourceTimer) {
      clearTimeout(sourceTimer)
      sourceTimer = null
    }
    const next = pendingSource
    pendingSource = null
    if (!next || !active) return
    setSource(next.url)
    loadLyric(next.lrc)
  }

  function play() {
    const el = currentEl()
    if (!el) return
    if (failed.value) {
      retry()
      return
    }
    // src 丢了（比如元素还没建出来）就先恢复当前曲
    if (!src.value) {
      if (songs.value.length) loadIndex(currentIndex.value, true)
      return
    }

    wantPlay = true
    stallFrom = 0
    hasPlayed.value = true
    if (el.readyState < 3) loading.value = true

    const result = el.play()
    if (!result || typeof result.then !== 'function') return
    result
      .then(() => {
        if (el !== currentEl()) return
        loading.value = false
        isPlaying.value = true
      })
      .catch((err) => {
        if (el !== currentEl()) return
        const name = err?.name || ''
        if (name === 'AbortError') return // 被新的加载打断，正常
        if (name === 'NotAllowedError') {
          wantPlay = false
          loading.value = false
          isPlaying.value = false
          notice.value = '浏览器拦住了自动播放，点一下播放按钮就行'
          return
        }
        loading.value = false
        isPlaying.value = !el.paused
        handleAudioError()
      })
  }

  function toggle() {
    // 已经失败：这一下当重试用，别在死元素上瞎点
    if (failed.value) {
      retry()
      return
    }

    // 还在防抖里：直接把换源落下去，再交给自动播放
    if (pendingSource) {
      wantPlay = true
      flushSource()
      return
    }

    const el = currentEl()
    if (!el) {
      // 元素还没建出来（歌单仍在加载），先催一下
      if (songs.value.length) loadIndex(currentIndex.value, true)
      return
    }

    // 元素已经没法用了（报过错）：不管当前是播是停，直接重建
    if (isBroken(el)) {
      loadIndex(currentIndex.value, true)
      return
    }
    // 以元素真实状态为准，影子状态错了也能靠这一下掰回来
    if (!el.paused) {
      wantPlay = false
      loading.value = false
      el.pause()
      return
    }
    play()
  }

  /** 元素是不是已经没法用了：没源、报过错、或者数据够了却没有有效时长 */
  function isBroken(el) {
    if (!src.value || el.error) return true
    // 还没拿到足够数据多半是在加载大文件，别当成坏元素重建、从头再下
    if (loading.value || el.readyState < 3) return false
    return !Number.isFinite(el.duration) || el.duration <= 0
  }

  async function loadLyric(url) {
    const token = ++lyricToken
    if (!url) {
      lyricLines.value = []
      return
    }
    // 歌词文本和解析结果都在 lyricStore 里缓存，切回上一首不用再请求
    const lines = await loadLyricFile(url)
    if (token !== lyricToken) return
    lyricLines.value = lines
  }

  function loadIndex(index, autoplay = wantPlay) {
    const len = songs.value.length
    if (!len) return

    const idx = ((index % len) + len) % len
    const song = songs.value[idx]

    currentIndex.value = idx
    songRetry = 0
    stallFixes = 0
    stallFrom = 0
    lastTickTime = -1
    lastActivityAt = Date.now()
    lastProgressBytes = -1
    lastBufferedEnd = -1
    failed.value = false
    loading.value = false
    notice.value = ''
    lyricLines.value = []
    currentTime.value = 0
    duration.value = 0
    seekPreview.value = null
    title.value = song.title || '未知歌曲'
    artist.value = song.author || '未知'
    cover.value = song.cover || ''

    if (!song.url) {
      failCurrent('歌曲链接无效')
      return
    }

    wantPlay = autoplay
    loading.value = autoplay
    // 新元素还没 play 事件，先把图标摆正，随后由事件接管
    isPlaying.value = false
    scheduleSource(song.url, song.lrc)
  }

  /* ---------- 歌单：缓存先上屏，接口回来只补差异 ---------- */

  /** 缓存里的列表先摆上：进页面就有歌，不用干等接口 */
  function hydrateFromCache() {
    if (songs.value.length) return
    const cached = readCache()
    if (!cached) return

    songs.value = cached.list
    playlistSig = cached.sig
    playlistLoading.value = false

    // 刚写进去的缓存说明地址还没过期，可以直接摆第一首；
    // 放了一晚上的缓存只用来铺列表，等接口把新地址换回来再建播放元素
    const ttl = Number.isFinite(config.music.cache?.revalidate)
      ? config.music.cache.revalidate
      : 60_000
    const fresh = cached.savedAt > 0 && Date.now() - cached.savedAt < ttl
    if (active && fresh && !src.value) loadIndex(0, false)
  }

  /** 指纹一致：内容没变，只把过期的临时地址换新，列表和播放都不动 */
  function syncVolatile(next) {
    if (next.length !== songs.value.length) return
    songs.value.forEach((song, index) => {
      const fresh = next[index]
      if (!fresh) return
      if (song.url !== fresh.url) song.url = fresh.url
      if (song.lrc !== fresh.lrc) song.lrc = fresh.lrc
      if (song.cover !== fresh.cover) song.cover = fresh.cover
    })
  }

  /**
   * 应用一份新拉到的歌单。
   * 内容没变就只换地址；真变了才替换列表，并尽量把正在播的那首「认回来」——
   * 刷新歌单不该把用户正听的歌打断。
   */
  function applyPlaylist(next) {
    if (!next.length) return
    const sig = signatureOf(next)

    if (!songs.value.length) {
      songs.value = next
      playlistSig = sig
      if (active && !src.value) loadIndex(0, false)
      return
    }

    if (sig === playlistSig) {
      syncVolatile(next)
    } else {
      const playing = songs.value[currentIndex.value]
      songs.value = next
      playlistSig = sig

      // 同一首（歌名 + 歌手）还在列表里：跟着挪索引，音频不重启
      const match = playing
        ? next.findIndex((song) => song.title === playing.title && song.author === playing.author)
        : -1
      if (match >= 0) currentIndex.value = match
      // 这首被删了：让它放完，索引夹回合法范围
      else if (src.value) currentIndex.value = Math.min(currentIndex.value, next.length - 1)
    }

    // 列表铺好了但还没有播放元素（缓存过期时就这样）：拿新地址摆第一首
    if (active && !src.value) loadIndex(currentIndex.value, false)
  }

  async function loadPlaylist({ force = false } = {}) {
    hydrateFromCache()
    playlistLoading.value = !songs.value.length

    try {
      let list = await fetchPlaylist({ force })
      if (!list.length) {
        // 接口挂了：有缓存就接着用缓存，没缓存才退回备用曲目
        if (songs.value.length) return
        console.warn('[player] 歌单为空，回退到备用曲目')
        list = config.music.fallback.map(normalizeSong).filter((song) => song.url)
      }
      if (!list.length) {
        notice.value = '歌单加载失败'
        wantPlay = false
        return
      }
      applyPlaylist(list)
    } finally {
      playlistLoading.value = false
    }
  }

  /**
   * 幂等地要歌单：播放器启动和音乐页挂载都会调它，
   * 同一时刻只跑一趟，重复调用拿的是同一个 Promise。
   */
  function ensurePlaylist(options) {
    if (playlistPromise) return playlistPromise
    playlistPromise = loadPlaylist(options).finally(() => {
      playlistPromise = null
    })
    return playlistPromise
  }

  /**
   * 重新拉歌单再接着试：签名过期时所有地址都会 403，
   * 本地重试多少次都没用，必须换一份新地址。有冷却，避免打接口。
   */
  async function rescue() {
    if (rescuing) return
    const now = Date.now()
    if (now - lastRescueAt < RESCUE_COOLDOWN) {
      failCurrent()
      return
    }
    lastRescueAt = now
    rescuing = true
    const auto = wantPlay
    const rescueSeq = loadSeq
    loading.value = false
    notice.value = '正在重新加载歌单…'

    // 缓存里那份地址同样过期了，这里必须强制要一份新的
    const list = await fetchPlaylist({ force: true })
    rescuing = false
    if (!active) return

    if (!list.length) {
      failCurrent('歌单刷新失败，音频加载失败，请重试或切换下一首')
      return
    }
    const playing = songs.value[currentIndex.value]
    songs.value = list
    playlistSig = signatureOf(list)
    consecutiveFail = 0
    // 等接口期间用户已经切歌/操作过了：只更新地址，别把人拽回原来的歌
    if (pendingSource || loadSeq !== rescueSeq) return
    // 尽量认回刚才那首，实在找不到就按原索引来
    const match = playing
      ? list.findIndex((song) => song.title === playing.title && song.author === playing.author)
      : -1
    notice.value = ''
    loadIndex(match >= 0 ? match : currentIndex.value, auto)
  }

  /**
   * 彻底失败：停下来明确告诉用户，等用户自己选「重试」还是「下一首」。
   * 不自动切歌，免得大文件/慢网络时莫名其妙跳到别的歌。
   */
  function failCurrent(message = '音频加载失败，请重试或切换下一首') {
    failed.value = true
    consecutiveFail = 0
    songRetry = 0
    wantPlay = false
    isPlaying.value = false
    loading.value = false
    notice.value = message
    if (advanceTimer) {
      clearTimeout(advanceTimer)
      advanceTimer = null
    }
    const el = currentEl()
    if (el) {
      try {
        el.pause()
      } catch {
        // 元素已经不可控时忽略
      }
    }
  }

  /** 一首歌彻底播不了：先尝试换一份新地址（歌单签名会过期），不行再让用户选 */
  function songFailed() {
    consecutiveFail += 1
    songRetry = 0
    loading.value = false
    if (consecutiveFail <= MAX_CONSECUTIVE_FAIL && canRescue()) {
      rescue()
      return
    }
    failCurrent()
  }

  function canRescue() {
    return !rescuing && Date.now() - lastRescueAt >= RESCUE_COOLDOWN
  }

  /** 用户点「重试」：重新加载当前这首；冷却过了顺便换一份新签名地址 */
  function retry() {
    if (!songs.value.length) {
      ensurePlaylist()
      return
    }
    failed.value = false
    notice.value = ''
    wantPlay = true
    if (canRescue()) {
      rescue()
      return
    }
    loadIndex(currentIndex.value, true)
  }

  function next() {
    if (!songs.value.length) {
      ensurePlaylist()
      return
    }
    loadIndex(currentIndex.value + 1, true)
  }

  function prev() {
    if (!songs.value.length) {
      ensurePlaylist()
      return
    }
    loadIndex(currentIndex.value - 1, true)
  }

  /* ---------- <audio> 事件 ---------- */
  /** 换源防抖期间旧元素还在，它的事件一律不当真；已经失败的歌也别被迟到事件改写状态 */
  function isCurrentTarget(event) {
    if (failed.value || pendingSource) return false
    const el = currentEl()
    if (!el) return false
    if (event?.target && event.target !== el) return false
    return true
  }

  /** 元数据到手就有总时长了：没播放时也能显示 04:38，而不是 00:00 */
  function handleMetadata(event) {
    if (!isCurrentTarget(event)) return
    const el = currentEl()
    if (!el) return
    lastActivityAt = Date.now()
    if (Number.isFinite(el.duration) && el.duration > 0) duration.value = el.duration
  }

  function handleCanPlay(event) {
    if (!isCurrentTarget(event)) return
    const el = currentEl()
    if (!el) return
    songRetry = 0
    lastActivityAt = Date.now()
    // 元素自带 autoplay，这里只兜住「本来想播但没播起来」的情况
    if (wantPlay && el.paused) play()
  }

  /** 真正开始出声了：加载态到此结束 */
  function handlePlaying(event) {
    if (!isCurrentTarget(event)) return
    loading.value = false
    isPlaying.value = true
    stallFrom = 0
    lastActivityAt = Date.now()
  }

  /** 缓冲导致暂停推流：机器还在跑，切回加载态继续等 */
  function handleWaiting(event) {
    if (!isCurrentTarget(event)) return
    if (wantPlay && !failed.value) loading.value = true
  }

  /** 下载有进展就续命：大文件只要能持续下数据就不算卡死 */
  function handleProgress(event) {
    if (!isCurrentTarget(event)) return
    const el = currentEl()
    if (!el) return
    const loaded = Number(event.loaded)
    let grew = false
    if (Number.isFinite(loaded) && loaded > lastProgressBytes) {
      lastProgressBytes = loaded
      grew = true
    }
    const buffered = bufferedEnd(el)
    if (buffered > lastBufferedEnd + 0.01) {
      lastBufferedEnd = buffered
      grew = true
    }
    if (grew) lastActivityAt = Date.now()
  }

  function handlePlay(event) {
    // 换歌时旧元素被替换，它的暂停事件可能比新元素的 play 晚到
    if (!isCurrentTarget(event)) return
    notice.value = ''
    isPlaying.value = true
    stallFrom = 0
    lastActivityAt = Date.now()
    const el = currentEl()
    if (el) el.volume = clamp(Number(volume.value) || 0, 0, 1)
  }

  function handlePause(event) {
    if (!isCurrentTarget(event)) return
    isPlaying.value = false
    if (!wantPlay) loading.value = false
  }

  function handleEnded(event) {
    if (!isCurrentTarget(event)) return
    isPlaying.value = false
    loading.value = false
    // 播完继续下一首，意图保持「在播」
    wantPlay = true
    next()
  }

  function handleTimeUpdate(event) {
    if (!isCurrentTarget(event)) return
    const el = event.target
    if (!el) return
    lastActivityAt = Date.now()
    currentTime.value = el.currentTime
    if (Number.isFinite(el.duration) && el.duration > 0) duration.value = el.duration
    if (!el.paused && !el.ended) {
      loading.value = false
      isPlaying.value = true
    }
    if (el.currentTime > 0.5) consecutiveFail = 0
  }

  function handleAudioError(event) {
    if (pendingSource || failed.value) return
    const el = currentEl()
    if (event?.target && event.target !== el) return
    // 没有源时的报错不算数，别把次数白白耗掉
    if (!el || !src.value) return

    const now = Date.now()
    if (errorHandledSeq === loadSeq && now - errorHandledAt < 250) return
    errorHandledSeq = loadSeq
    errorHandledAt = now
    loading.value = false

    const seq = loadSeq
    if (songRetry < MAX_SONG_RETRY) {
      songRetry += 1
      if (wantPlay) loading.value = true
      schedule(() => {
        if (seq !== loadSeq) return
        const target = currentEl()
        if (!target) return
        // 重新 load() 从零开始下载，进度计时也一起归零
        stallFrom = 0
        lastTickTime = -1
        lastActivityAt = Date.now()
        lastProgressBytes = -1
        lastBufferedEnd = -1
        target.load()
        if (wantPlay) play()
      }, 300 * songRetry)
      return
    }
    songFailed()
  }

  /* ---------- 卡死自愈 ---------- */
  function healthCheck() {
    const el = currentEl()
    if (!el || !wantPlay || failed.value) {
      stallFrom = 0
      lastTickTime = -1
      return
    }

    const now = Date.now()
    const buffered = bufferedEnd(el)
    if (buffered > lastBufferedEnd + 0.01) {
      lastBufferedEnd = buffered
      lastActivityAt = now
    }

    // 只有「进度真的在走」才算正常：paused，或者根本没数据都算卡住
    const moving = !el.paused && !el.ended && el.currentTime !== lastTickTime
    lastTickTime = el.currentTime
    if (moving) {
      stallFrom = 0
      stallFixes = 0
      consecutiveFail = 0
      loading.value = false
      lastActivityAt = now
      // 元素才是真相：进度在走就把图标掰回「播放中」，别让影子状态骗人
      isPlaying.value = true
      return
    }

    if (el.ended) {
      loading.value = false
      return
    }

    // 数据还不够播（readyState 没到 HAVE_FUTURE_DATA）：算「加载中」而不是卡死。
    // 只要下载/缓冲还在推进就一直等，大文件慢网络多给点耐心。
    if (el.readyState < 3) {
      loading.value = true
      if (!stallFrom) stallFrom = now
      const quietFor = now - Math.max(stallFrom, lastActivityAt)
      if (quietFor < LOAD_STALL_TIMEOUT) return
      stallFrom = now
      if (stallFixes < 1) {
        stallFixes += 1
        // 真的完全没有进展才重建一次，别动不动就把下载进度丢掉
        setSource(src.value)
        return
      }
      songFailed()
      return
    }

    // 数据够了却没在走：如果元素停着就先重新拉起（被浏览器拦截会走 NotAllowed）
    if (el.paused) {
      play()
      return
    }

    if (!stallFrom) stallFrom = now
    if (now - stallFrom < STALL_TIMEOUT) return
    stallFrom = 0
    if (stallFixes < 1) {
      stallFixes += 1
      // 重建元素比 load() 干净，能清掉「在播但拿不到数据」的怪状态
      setSource(src.value)
      return
    }
    songFailed()
  }

  /* ---------- 进度条 / 音量 ---------- */
  function seek(event) {
    const el = currentEl()
    if (!el) return

    let total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0
    if (!total && el.seekable?.length) total = el.seekable.end(0)
    if (!total) return

    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1)
    const target = ratio * total

    try {
      el.currentTime = target
    } catch {
      // 元数据没到位时有的浏览器会拒绝，下一次 timeupdate 会补上
    }
    currentTime.value = target
    if (!duration.value) duration.value = total
    seekPreview.value = null
    // 本来就是播放状态，拖完继续播
    if (wantPlay && el.paused) play()
  }

  watch(volume, (value) => {
    const el = currentEl()
    if (el) el.volume = clamp(Number(value) || 0, 0, 1)
  })

  /* ---------- 键盘控制 ---------- */
  function isTyping(target) {
    return !!target?.closest?.('input, textarea, select, button')
  }

  function handleKeydown(event) {
    // 首屏的空格/方向键归滚动管（App 会先 preventDefault），别抢
    if (!shortcutsOn.value || event.defaultPrevented) return
    const el = currentEl()
    if (!el || isTyping(event.target)) return

    const total = el.duration
    if (!Number.isFinite(total) || total <= 0) return

    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        event.preventDefault()
        const step = Math.max(total * 0.03, 1)
        const base = seekPreview.value ?? el.currentTime
        seekPreview.value = clamp(base + (event.key === 'ArrowRight' ? step : -step), 0, total)
        break
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        event.preventDefault()
        const delta = event.key === 'ArrowUp' ? 0.01 : -0.01
        volume.value = Number(clamp(Number(volume.value) + delta, 0, 1).toFixed(2))
        break
      }
      case ' ':
        event.preventDefault()
        toggle()
        break
      default:
        break
    }
  }

  function handleKeyup(event) {
    const el = currentEl()
    if (!el) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (seekPreview.value === null) return
    try {
      el.currentTime = clamp(seekPreview.value, 0, el.duration || 0)
    } catch {
      // 忽略
    }
    seekPreview.value = null
    if (wantPlay && el.paused) play()
  }

  /* ---------- 调试面板 ---------- */
  function toggleDevTools() {
    devVisible.value = !devVisible.value
  }

  /** 播放列表点选：点当前这首就当播放/暂停用，别从头再来 */
  function playIndex(index) {
    if (index === currentIndex.value && src.value) {
      toggle()
      return
    }
    loadIndex(index, true)
  }

  function playByIndex() {
    const index = Number.parseInt(devInput.value, 10)
    if (!Number.isInteger(index) || index < 0 || index >= songs.value.length) {
      notice.value = `请输入 0 - ${songs.value.length - 1} 之间的序号`
      return
    }
    loadIndex(index, true)
  }

  function start() {
    // 单例：<PlayerAudio> 只会挂一次，重复调用直接忽略
    if (active) return
    active = true
    window.addEventListener('keydown', handleKeydown)
    window.addEventListener('keyup', handleKeyup)
    healthTimer = setInterval(healthCheck, HEALTH_INTERVAL)
    // 缓存里有列表就先上屏，没有再去要
    ensurePlaylist().then(() => {
      // 音乐页可能比播放器先挂：那时歌单已经铺好了，但元素还没建
      if (active && !src.value && songs.value.length) loadIndex(currentIndex.value, false)
    })
  }

  function stop() {
    active = false
    window.removeEventListener('keydown', handleKeydown)
    window.removeEventListener('keyup', handleKeyup)
    if (healthTimer) clearInterval(healthTimer)
    if (advanceTimer) clearTimeout(advanceTimer)
    if (sourceTimer) clearTimeout(sourceTimer)
    healthTimer = null
    advanceTimer = null
    sourceTimer = null
    pendingSource = null
    wantPlay = false
    loading.value = false
    failed.value = false
    lyricToken += 1

    const el = currentEl()
    if (el) el.pause()
    // 清掉源，元素随之销毁，也不会在后台继续拉流
    src.value = ''
  }

  return {
    audioRef,
    songs,
    currentIndex,
    title,
    artist,
    cover,
    src,
    loadKey,
    shouldAutoplay,
    lyricView,
    currentLyric,
    notice,
    loading,
    failed,
    isPlaying,
    hasPlayed,
    percent,
    currentText,
    durationText,
    volume,
    devVisible,
    devInput,
    playlistLoading,
    shortcutsOn,
    ensurePlaylist,
    setLyricWindow,
    next,
    prev,
    toggle,
    retry,
    seek,
    playIndex,
    start,
    stop,
    handleCanPlay,
    handleMetadata,
    handlePlaying,
    handleWaiting,
    handleProgress,
    handlePlay,
    handlePause,
    handleEnded,
    handleTimeUpdate,
    handleAudioError,
    toggleDevTools,
    playByIndex,
  }
}

/** 全局只有这一份状态；页面切走时它和 <audio> 都还在 */
const player = createPlayer()

export function usePlayer() {
  return player
}

/** 由 <PlayerAudio> 调用：整个应用生命周期内只跑一次 */
export function startPlayer() {
  player.start()
}

export function stopPlayer() {
  player.stop()
}
