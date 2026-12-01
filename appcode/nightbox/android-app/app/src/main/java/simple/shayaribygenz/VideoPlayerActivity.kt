package simple.shayaribygenz

import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.app.DownloadManager
import android.content.Context
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Log
import android.util.Rational
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.AdSize
import com.google.android.gms.ads.AdView
import com.google.android.gms.ads.LoadAdError
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import android.media.MediaMetadataRetriever
import androidx.appcompat.app.AlertDialog
import androidx.media3.common.util.UnstableApi
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONObject
import simple.shayaribygenz.UiExtensions.applyPressScale
import simple.shayaribygenz.UiExtensions.vibrateTick

class VideoPlayerActivity : AppCompatActivity() {

    private lateinit var playerView: PlayerView
    private lateinit var playerViewFullscreen: PlayerView
    private lateinit var webViewPlayer: WebView
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var errorOverlay: LinearLayout
    private lateinit var tvErrorMessage: TextView
    private lateinit var tvLoadingText: TextView
    private lateinit var tvVideoMetaDetails: TextView
    private lateinit var btnRetry: Button
    private lateinit var btnTopBack: ImageView
    private lateinit var btnFullscreen: ImageView
    private lateinit var btnExitFullscreen: ImageView
    private lateinit var mainContent: LinearLayout
    private lateinit var fullscreenPlayerContainer: FrameLayout
    private lateinit var adBannerContainerTop: FrameLayout
    private lateinit var mrecPlayerContainer: FrameLayout
    private var bannerAdView: AdView? = null

    // Advance Player HUD & Controls
    private lateinit var hudOverlay: LinearLayout
    private lateinit var tvHudText: TextView
    private lateinit var hudOverlayFullscreen: LinearLayout
    private lateinit var tvHudTextFullscreen: TextView
    private var hudDismissRunnable: Runnable? = null

    // Advance Player State (Aspect ratio & Playback speeds)
    private var currentResizeModeIndex = 0
    private val resizeModes = intArrayOf(
        AspectRatioFrameLayout.RESIZE_MODE_FIT,
        AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
        AspectRatioFrameLayout.RESIZE_MODE_FILL
    )
    private val resizeModeLabels = arrayOf("Fit (Original)", "Crop to Fill", "Stretch")

    private var currentSpeedIndex = 0
    private val playbackSpeeds = floatArrayOf(1.0f, 1.25f, 1.5f, 2.0f, 0.75f)
    private var isTemporaryFastForward = false
    private var speedBeforeFastForward = 1.0f

    private var player: ExoPlayer? = null
    private var videoId: String? = null
    private var localVideoUri: String? = null
    private var isFullscreen = false
    private var usingWebView = false
    private var playbackTokenRetryUsed = false
    private var processingRetryCount = 0
    private var viewSessionId: String? = null
    private var viewToken: String? = null
    private var viewQualified = false
    private var viewQualificationInFlight = false
    private var viewQualificationAttempts = 0
    private var minimumWatchSeconds = 5
    private var viewQualificationJob: Job? = null
    private var linkSlug: String? = null
    private var remoteHlsUrl: String? = null
    private var remoteProgressiveUrl: String? = null
    private var prefetchedMediaType: String? = null
    private var progressiveFallbackUsed = false
    private var remotePlaybackExpiresAtEpoch: Long = 0L
    private var downloadUrl: String? = null
    private var durationUpdateRunnable: Runnable? = null
    private var shouldResumePlayback = false
    private var restoredPositionMs = 0L
    private var restoredPlayWhenReady = false
    private var resolvedVideoTitle: String = "NightBox Video"
    private var resolvedDurationMs: Long = 256_000L
    private var resolvedContentLength: Long = 11_220_967L
    private val apiClient get() = NetworkClient.client
    private var videoPlaybackEnded = false
    private var indexingJob: kotlinx.coroutines.Job? = null
    private var indexingCall: okhttp3.Call? = null

    private fun formatCleanTitle(raw: String): String {
        return raw.replace("_", " ")
            .replace(Regex("""\?+"""), "")
            .replace(Regex("""\s+"""), " ")
            .trim()
    }

    companion object {
        private const val TAG = "VideoPlayerActivity"
    }

    private val backendOrigin: String by lazy {
        val backend = Uri.parse(BuildConfig.BACKEND_URL)
        buildString {
            append(backend.scheme ?: "https")
            append("://")
            append(backend.host ?: "localhost")
            if (backend.port != -1) append(":${backend.port}")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Fullscreen immersive (modern approach)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        setContentView(R.layout.activity_video_player)

        restoredPositionMs = savedInstanceState?.getLong("player_position_ms", 0L) ?: 0L
        restoredPlayWhenReady = savedInstanceState?.getBoolean("player_play_when_ready", true) ?: true

        // Bind views
        playerView = findViewById(R.id.playerView)
        playerViewFullscreen = findViewById(R.id.playerViewFullscreen)
        webViewPlayer = findViewById(R.id.webViewPlayer)
        loadingOverlay = findViewById(R.id.loadingOverlay)
        errorOverlay = findViewById(R.id.errorOverlay)
        tvErrorMessage = findViewById(R.id.tvErrorMessage)
        tvLoadingText = findViewById(R.id.tvLoadingText)
        tvVideoMetaDetails = findViewById(R.id.tvVideoMetaDetails)
        btnRetry = findViewById(R.id.btnRetry)
        btnTopBack = findViewById(R.id.btnTopBack)
        btnFullscreen = findViewById(R.id.btnFullscreen)
        btnExitFullscreen = findViewById(R.id.btnExitFullscreen)
        mainContent = findViewById(R.id.mainContent)
        fullscreenPlayerContainer = findViewById(R.id.fullscreenPlayerContainer)
        adBannerContainerTop = findViewById(R.id.adBannerContainerTop)
        mrecPlayerContainer = findViewById(R.id.mrecPlayerContainer)

        // Advance Player HUD views
        hudOverlay = findViewById(R.id.hudOverlay)
        tvHudText = findViewById(R.id.tvHudText)
        hudOverlayFullscreen = findViewById(R.id.hudOverlayFullscreen)
        tvHudTextFullscreen = findViewById(R.id.tvHudTextFullscreen)

        // Get video ID from intent or deep link
        videoId = getVideoIdFromIntent()
        linkSlug = intent?.getStringExtra("link_slug") ?: intent?.data?.getQueryParameter("link")
        localVideoUri = intent?.getStringExtra("local_video_uri") ?: intent?.getStringExtra("local_path")
        val videoTitle = intent?.getStringExtra("video_title")

        // FileInfoActivity prefetches authorization while ads are visible.
        // Reuse it so opening the player does not wait for a second request.
        remoteHlsUrl = intent?.getStringExtra("prefetched_manifest_url")
        remoteProgressiveUrl = intent?.getStringExtra("prefetched_media_url")
        prefetchedMediaType = intent?.getStringExtra("prefetched_media_type")
        remotePlaybackExpiresAtEpoch = intent?.getLongExtra("prefetched_expires_at_epoch", 0L) ?: 0L
        viewSessionId = intent?.getStringExtra("prefetched_session_id")
        viewToken = intent?.getStringExtra("prefetched_view_token")
        downloadUrl = intent?.getStringExtra("prefetched_download_url")
        minimumWatchSeconds = intent?.getIntExtra("prefetched_min_watch_seconds", 5)?.coerceAtLeast(1) ?: 5

        // Always refresh playback metadata: a link may have switched from a
        // legacy MP4 to the CDN HLS playlist since FileInfoActivity opened.
        val passedDurationSec = intent?.getIntExtra("video_duration_sec", 0) ?: 0
        if (passedDurationSec > 0) {
            resolvedDurationMs = passedDurationSec * 1000L
        }
        val passedSizeBytes = intent?.getLongExtra("video_size_bytes", 0L) ?: 0L
        if (passedSizeBytes > 0L) {
            resolvedContentLength = passedSizeBytes
        }

        if (videoId == null && localVideoUri == null) {
            showError("Invalid video link. No video ID found.")
            return
        }

        if (!videoTitle.isNullOrBlank()) {
            resolvedVideoTitle = formatCleanTitle(videoTitle)
        }
        tvVideoMetaDetails.text = resolvedVideoTitle

        btnTopBack.visibility = View.VISIBLE
        loadVideoAndAds()

        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                handleBackNavigation()
            }
        })

        // Back button for loading/error overlay with press-scale feedback
        btnTopBack.applyPressScale {
            handleBackNavigation()
        }

        // Retry button
        btnRetry.applyPressScale {
            errorOverlay.visibility = View.GONE
            loadingOverlay.visibility = View.VISIBLE
            btnTopBack.visibility = View.VISIBLE
            processingRetryCount = 0
            playbackTokenRetryUsed = false
            if (localVideoUri == null && videoId != null) {
                loadRemoteVideoMetadata()
            }
            initializePlayer()
        }

        // Fullscreen buttons
        btnFullscreen.setOnClickListener { enterFullscreen() }
        btnExitFullscreen.setOnClickListener { exitFullscreen() }

        // Modern PlayerControlView Fullscreen Button Listener
        playerView.setFullscreenButtonClickListener { isFullscreen ->
            if (isFullscreen) enterFullscreen() else exitFullscreen()
        }
        playerViewFullscreen.setFullscreenButtonClickListener { isFullscreen ->
            if (isFullscreen) enterFullscreen() else exitFullscreen()
        }

        // Setup Advance Player controls & gestures
        setupAdvanceControls(playerView)
        setupAdvanceControls(playerViewFullscreen)
        setupAdvanceGestures(playerView)
        setupAdvanceGestures(playerViewFullscreen)

        // Share button with modern haptic press feedback
        findViewById<LinearLayout>(R.id.btnShare)?.applyPressScale {
            shareVideo()
        }

        // Download is deliberately separate from playback. Playback uses
        // bounded network buffering; a full file is fetched only after this
        // explicit user action.
        findViewById<LinearLayout>(R.id.btnDownloadVideo)?.applyPressScale {
            startManualDownload()
        }

        // Telegram join button with modern haptic press feedback
        findViewById<LinearLayout>(R.id.btnTelegramJoin)?.applyPressScale {
            openTelegram()
        }

    }

    private fun loadVideoAndAds() {
        // Enforce 100% muted ads while inside the video player to completely prevent audio collision
        AdManager.setAdsMuted(true)

        lifecycleScope.launch {
            if (videoId != null && localVideoUri == null) {
                loadRemoteVideoMetadata()
            }
            initializePlayer()
            // Give video player full CPU & network priority first; load banner & MREC with a small delay
            window.decorView.postDelayed({
                if (!isFinishing && !isDestroyed) {
                    loadBannerAdWhenReady(adBannerContainerTop)
                    loadMrecAdUnderPlayer()
                }
            }, 1_500L)
        }
    }

    private fun loadRemoteVideoMetadata() {
        val vid = videoId ?: return
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                // If title is default, try resolving from link slug
                val currentSlug = linkSlug
                if (!currentSlug.isNullOrBlank() && (resolvedVideoTitle == "NightBox Video" || resolvedVideoTitle == "Exclusive Premium Video")) {
                    try {
                        val linkReq = Request.Builder()
                            .url("${BuildConfig.BACKEND_URL}/api/links/${Uri.encode(currentSlug)}")
                            .build()
                        apiClient.newCall(linkReq).execute().use { resp ->
                            if (resp.isSuccessful) {
                                val linkJson = JSONObject(resp.body?.string().orEmpty())
                                val rawTitle = linkJson.optJSONObject("link")?.optString("title")
                                if (!rawTitle.isNullOrBlank()) {
                                    resolvedVideoTitle = formatCleanTitle(rawTitle)
                                }
                            }
                        }
                    } catch (_: Exception) {}
                }

                val request = Request.Builder()
                    .url("${BuildConfig.BACKEND_URL}/video/${Uri.encode(vid)}")
                    .get()
                    .build()
                apiClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@use
                    val payload = JSONObject(response.body?.string().orEmpty())
                    val video = payload.optJSONObject("video") ?: return@use

                    // Never read or cache unsigned playback URLs (hlsUrl, cdnUrl, streamUrl, originHlsUrl)
                    // Playback authorization happens only after Play is pressed via requestPlaybackTokenAndInitialize()
                    val fetchedDownloadUrl = video.optString("downloadUrl")
                        .takeIf { it.startsWith("https://") }
                    val title = video.optString("title").takeIf { it.isNotBlank() }
                    val videoSize = video.optLong("size", 0L)
                    val durationSec = video.optInt("duration", 0)

                    withContext(Dispatchers.Main) {
                        if (fetchedDownloadUrl != null) downloadUrl = fetchedDownloadUrl
                        if (title != null) resolvedVideoTitle = formatCleanTitle(title)
                        if (videoSize > 0L) resolvedContentLength = videoSize
                        if (durationSec > 0) resolvedDurationMs = durationSec * 1000L
                        updateVideoMetaDetails()
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "Background video metadata load failed", error)
            }
        }
    }

    /**
     * Extract video ID from deep link or intent extras
     */
    private fun getVideoIdFromIntent(): String? {
        // Check for deep link
        val data: Uri? = intent?.data
        if (data != null) {
            // URL format: https://video.nightbox.in/watch/VIDEO_ID or nightbox://watch/VIDEO_ID
            val pathSegments = if (data.scheme.equals("nightbox", ignoreCase = true)) {
                listOf(data.host.orEmpty()) + data.pathSegments
            } else {
                data.pathSegments
            }
            if (pathSegments.size >= 2 && pathSegments[0].equals("watch", ignoreCase = true)) {
                linkSlug = data.getQueryParameter("link")
                return pathSegments[1]
            }
        }

        // Check for explicit extra
        val extraId = intent?.getStringExtra("video_id")
        if (extraId != null) return extraId

        return null
    }

    /**
     * Initialize player — tries native ExoPlayer first, falls back to WebView embed
     */
    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun initializePlayer() {
        // Release any existing player
        releasePlayer()
        usingWebView = false

        // FileInfo prefetch tokens are intentionally short-lived. Never try
        // to play an expired signed URL; obtain a fresh authorized URL.
        if (localVideoUri == null && playbackUrlExpired()) {
            remoteHlsUrl = null
            remoteProgressiveUrl = null
            prefetchedMediaType = null
        }

        if (localVideoUri != null) {
            // Local files always use ExoPlayer
            initExoPlayerLocal()
        } else {
            if (remoteHlsUrl != null || remoteProgressiveUrl != null) {
                initExoPlayerHls(isProgressive = prefetchedMediaType == "progressive" || remoteHlsUrl == null)
            } else {
                requestPlaybackTokenAndInitialize()
            }
        }
    }

    private fun playbackUrlExpired(): Boolean {
        return remotePlaybackExpiresAtEpoch > 0L &&
            remotePlaybackExpiresAtEpoch <= (System.currentTimeMillis() / 1000L) + 5L
    }

    private fun requestPlaybackTokenAndInitialize() {
        val vid = videoId ?: run {
            showError("Invalid video link. No video ID found.")
            return
        }

        loadingOverlay.visibility = View.VISIBLE
        btnTopBack.visibility = View.VISIBLE
        tvLoadingText.text = "Preparing your video…"

        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val jsonBody = JSONObject().apply {
                    val slug = linkSlug?.takeIf { it.isNotBlank() }
                    if (slug != null) {
                        put("linkSlug", slug)
                        put("slug", slug)
                    }
                }
                val requestBody = jsonBody.toString().toRequestBody("application/json".toMediaType())

                val request = Request.Builder()
                    .url("${BuildConfig.BACKEND_URL}/api/videos/${Uri.encode(vid)}/playback-token")
                    .post(requestBody)
                    .build()

                apiClient.newCall(request).execute().use { response ->
                    val respCode = response.code
                    val bodyString = response.body?.string().orEmpty()
                    val responseBody = try { JSONObject(bodyString) } catch (_: Exception) { JSONObject() }
                    val responseProgressive = responseBody.optString("mediaUrl").takeIf { it.isNotBlank() }
                    val responseManifest = responseBody.optString("manifestUrl").takeIf { it.isNotBlank() }

                    // A processing/repair response can be 200 or 202,
                    // depending on the proxy and deployment. The presence of
                    // an authorized mediaUrl is the important signal: start
                    // MP4 immediately and let HLS continue in the background.
                    // Never make the user wait for a status code or stage text.
                    val hasProcessingFallback = responseProgressive != null &&
                        (respCode == 202 || responseBody.optBoolean("processing") || responseBody.optString("fallbackReason").isNotBlank() || responseBody.optString("mediaType") == "progressive")
                    if (hasProcessingFallback) {
                        withContext(Dispatchers.Main) {
                            remoteHlsUrl = responseManifest
                            remoteProgressiveUrl = responseProgressive
                            progressiveFallbackUsed = false
                            prefetchedMediaType = "progressive"
                            remotePlaybackExpiresAtEpoch = responseBody.optLong("expiresAtEpoch", 0L)
                            viewSessionId = responseBody.optString("sessionId").takeIf { it.isNotBlank() }
                            viewToken = responseBody.optString("viewToken").takeIf { it.isNotBlank() }
                            minimumWatchSeconds = responseBody.optInt("minWatchSeconds", 5).coerceAtLeast(1)
                            processingRetryCount = 0
                            initExoPlayerHls(isProgressive = true)
                        }
                        return@use
                    }

                    // Treat 202 as processing and retry every 5 seconds, maximum 24 attempts
                    if (respCode == 202 || respCode == 409) {
                        val processingBody = responseBody
                        val status = processingBody.optString("playbackStatus")
                        val processingStage = processingBody.optString("processingStage").takeIf { it.isNotBlank() }
                        withContext(Dispatchers.Main) {
                            if (status == "failed" || respCode == 409) {
                                showError("This video is not available right now. Please try again later.")
                            } else {
                                tvLoadingText.text = processingStage ?: "Preparing your video…"
                                if (++processingRetryCount <= 24) {
                                    window.decorView.postDelayed({
                                        if (!isFinishing && !isDestroyed) requestPlaybackTokenAndInitialize()
                                    }, 5_000L)
                                } else {
                                    showError("Your video is still being prepared. Tap Retry shortly.")
                                }
                            }
                        }
                        return@use
                    }

                    // Keep server-side state details out of the user-facing player.
                    if (respCode == 403) {
                        withContext(Dispatchers.Main) {
                            showError("This video is not available right now.")
                        }
                        return@use
                    }

                    if (!response.isSuccessful) {
                        throw IllegalStateException("Video is not available right now ($respCode)")
                    }

                    // Accept only an authorized manifest or temporary processing media URL.
                    val payload = responseBody
                    val manifest = responseManifest
                    val progressive = responseProgressive
                    if (manifest == null && progressive == null) throw IllegalStateException("Video stream is not available right now")
                    val sId = payload.optString("sessionId").takeIf { it.isNotBlank() }
                    val vToken = payload.optString("viewToken").takeIf { it.isNotBlank() }

                    // Accept optional title or downloadUrl if provided in playback-token response
                    val tokenTitle = payload.optString("title").takeIf { it.isNotBlank() }
                    val tokenDownloadUrl = payload.optString("downloadUrl").takeIf { it.startsWith("https://") }

                    val mediaType = payload.optString("mediaType")
                    withContext(Dispatchers.Main) {
                        processingRetryCount = 0
                        viewQualificationAttempts = 0
                        viewQualificationInFlight = false
                        viewQualified = false
                        remoteHlsUrl = manifest
                        remoteProgressiveUrl = progressive
                        progressiveFallbackUsed = false
                        remotePlaybackExpiresAtEpoch = payload.optLong("expiresAtEpoch", 0L)
                        viewSessionId = sId
                        viewToken = vToken
                        minimumWatchSeconds = payload.optInt("minWatchSeconds", 5).coerceAtLeast(1)
                        viewQualified = false
                        tokenTitle?.let { resolvedVideoTitle = formatCleanTitle(it) }
                        tokenDownloadUrl?.let { downloadUrl = it }
                        updateVideoMetaDetails()
                        initExoPlayerHls(isProgressive = mediaType == "progressive" || manifest == null)
                    }
                }
            } catch (error: Exception) {
                Log.e(TAG, "Playback token request failed", error)
                withContext(Dispatchers.Main) {
                    showError("Video stream could not be played. Tap Retry.")
                }
            }
        }
    }

    /**
     * ExoPlayer for local video files
     */
    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun initExoPlayerLocal() {
        val loadControl = androidx.media3.exoplayer.DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs = */ 2_500,
                /* maxBufferMs = */ 15_000,
                /* bufferForPlaybackMs = */ 250,
                /* bufferForPlaybackAfterRebufferMs = */ 500
            )
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        val audioAttributes = androidx.media3.common.AudioAttributes.Builder()
            .setUsage(androidx.media3.common.C.USAGE_MEDIA)
            .setContentType(androidx.media3.common.C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()

        player = ExoPlayer.Builder(this)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .build()
        playerView.player = player
        // Only attach to playerViewFullscreen when entering fullscreen mode

        val mediaItem = MediaItem.fromUri(Uri.parse(localVideoUri))
        player?.setMediaItem(mediaItem)
        player?.prepare()
        player?.playWhenReady = true

        addPlayerListener()
    }

    /**
     * ExoPlayer with a CDN MP4 source.
     */
    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun initExoPlayerHls(isProgressive: Boolean = false) {
        val vid = videoId ?: return

        val mediaUrl = (if (isProgressive) remoteProgressiveUrl else remoteHlsUrl) ?: run {
            showError("Video URL is unavailable.")
            return
        }
        Log.d(TAG, "Trying signed HLS URL: $mediaUrl")

        // Create HTTP data source with proper headers & cross-protocol redirects
        val httpDataSourceFactory = DefaultHttpDataSource.Factory()
            .setDefaultRequestProperties(mapOf(
                "Referer" to "$backendOrigin/",
                "Origin" to backendOrigin
            ))
            .setAllowCrossProtocolRedirects(true)
            .setKeepPostFor302Redirects(true)
            .setConnectTimeoutMs(6000)
            .setReadTimeoutMs(10000)

        // Playback must remain session-only. Do not attach a persistent disk
        // cache here: HLS sources fetch only the segments needed for the current bounded buffer.
        val playbackDataSourceFactory = httpDataSourceFactory

        val mediaSource = if (isProgressive) {
            ProgressiveMediaSource.Factory(playbackDataSourceFactory)
                .createMediaSource(MediaItem.fromUri(mediaUrl))
        } else {
            HlsMediaSource.Factory(playbackDataSourceFactory)
                .setAllowChunklessPreparation(true)
                .createMediaSource(MediaItem.fromUri(mediaUrl))
        }

        // Bounded buffer: processing fallback and HLS both avoid full-file downloads.
        val loadControl = androidx.media3.exoplayer.DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                15_000,
                30_000,
                1_000,
                2_500
            )
            .setBackBuffer(0, false)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        // Hardware decoder fallback: fixes sound-only/black-video devices
        val renderersFactory = DefaultRenderersFactory(this)
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
            .setEnableDecoderFallback(true)

        // 720p Mobile Resolution Cap: saves 60% bandwidth while staying clear on mobile screens
        val trackSelector = DefaultTrackSelector(this).apply {
            setParameters(
                buildUponParameters()
                    .setMaxVideoSize(1280, 720)
                    .setMaxVideoBitrate(2_200_000)
                    .setExceedVideoConstraintsIfNecessary(true)
            )
        }

        val audioAttributes = androidx.media3.common.AudioAttributes.Builder()
            .setUsage(androidx.media3.common.C.USAGE_MEDIA)
            .setContentType(androidx.media3.common.C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()

        player = ExoPlayer.Builder(this, renderersFactory)
            .setTrackSelector(trackSelector)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .setSeekBackIncrementMs(5_000L)
            .setSeekForwardIncrementMs(15_000L)
            .build()

        playerView.player = player
        player?.setMediaSource(mediaSource)
        player?.prepare()
        // Prepare a bounded buffer and start immediately, like YouTube. This
        // is streaming only; no full MP4 is downloaded.
        player?.playWhenReady = true

        // Listen for errors and playback states
        player?.addListener(object : Player.Listener {
            override fun onRenderedFirstFrame() {
                loadingOverlay.visibility = View.GONE
                btnTopBack.visibility = View.GONE
                playerView.visibility = View.VISIBLE
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    loadingOverlay.visibility = View.GONE
                    btnTopBack.visibility = View.GONE
                    playerView.visibility = View.VISIBLE
                    qualifyAfterFiveSeconds()
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_READY -> {
                        Log.d(TAG, "ExoPlayer CDN media ready")
                        loadingOverlay.visibility = View.GONE
                        btnTopBack.visibility = View.GONE
                        playerView.visibility = View.VISIBLE
                        updateVideoMetaDetails()
                        restorePlayerPositionIfNeeded()
                        scheduleDurationUpdates()
                    }
                    Player.STATE_BUFFERING -> {
                        if (playerView.visibility != View.VISIBLE) {
                            loadingOverlay.visibility = View.VISIBLE
                            btnTopBack.visibility = View.VISIBLE
                        }
                    }
                    Player.STATE_ENDED -> {
                        Log.d(TAG, "Video playback ended.")
                        videoPlaybackEnded = true
                    }
                    Player.STATE_IDLE -> { /* Idle */ }
                }
            }

            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int
            ) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    player?.playWhenReady = true
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                Log.e(TAG, "Native playback failed (${error.errorCode})", error)
                // HLS is preferred, but a transient manifest/segment/CDN error
                // must not strand the user. The backend returns an authorized
                // range-based MP4 URL alongside the manifest, so switch to it
                // immediately before spending the one token-refresh retry.
                if (!isProgressive && !progressiveFallbackUsed && remoteProgressiveUrl != null && localVideoUri == null) {
                    progressiveFallbackUsed = true
                    releasePlayer()
                    window.decorView.postDelayed({
                        if (!isFinishing && !isDestroyed) initExoPlayerHls(isProgressive = true)
                    }, 150L)
                    return
                }
                if (!playbackTokenRetryUsed && localVideoUri == null) {
                    playbackTokenRetryUsed = true
                    // Force a fresh token on retry. Reusing the prefetched
                    // URL can loop forever after its 60-second expiry.
                    remoteHlsUrl = null
                    remoteProgressiveUrl = null
                    progressiveFallbackUsed = false
                    prefetchedMediaType = null
                    remotePlaybackExpiresAtEpoch = 0L
                    window.decorView.postDelayed({
                        if (!isFinishing && !isDestroyed) initializePlayer()
                    }, 350L)
                } else {
                    releasePlayer()
                    showError("Video stream could not be played. Tap Retry.")
                }
            }

            override fun onTimelineChanged(timeline: androidx.media3.common.Timeline, reason: Int) {
                updateVideoMetaDetails()
            }
        })
    }

    /**
     * Add standard player listener for local files
     */
    private fun addPlayerListener() {
        player?.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) qualifyAfterFiveSeconds()
            }
            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_READY -> {
                        loadingOverlay.visibility = View.GONE
                        btnTopBack.visibility = View.GONE
                        playerView.visibility = View.VISIBLE
                        updateVideoMetaDetails()
                        restorePlayerPositionIfNeeded()
                        scheduleDurationUpdates()
                    }
                    Player.STATE_BUFFERING -> {
                        if (playerView.visibility != View.VISIBLE) {
                            loadingOverlay.visibility = View.VISIBLE
                            btnTopBack.visibility = View.VISIBLE
                        }
                    }
                    Player.STATE_ENDED -> {
                        Log.d(TAG, "Local video playback ended.")
                        videoPlaybackEnded = true
                    }
                    Player.STATE_IDLE -> { /* Idle */ }
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                showError("Playback error: ${error.message}")
            }

            override fun onTimelineChanged(timeline: androidx.media3.common.Timeline, reason: Int) {
                updateVideoMetaDetails()
            }
        })
    }

    private fun restorePlayerPositionIfNeeded() {
        player?.let { current ->
            if (restoredPositionMs > 0L && current.duration > 0L) {
                current.seekTo(restoredPositionMs.coerceAtMost(current.duration))
                restoredPositionMs = 0L
            }
            // Remote playback is prepared paused on first open. Local gallery
            // videos keep their existing immediate-play behavior.
            if (localVideoUri == null) current.playWhenReady = restoredPlayWhenReady
        }
    }

    private fun scheduleDurationUpdates() {
        durationUpdateRunnable?.let { window.decorView.removeCallbacks(it) }
        val runnable = object : Runnable {
            override fun run() {
                updateVideoMetaDetails()
                val duration = player?.duration ?: 0L
                if (duration <= 0L && !isFinishing) {
                    window.decorView.postDelayed(this, 500L)
                }
            }
        }
        durationUpdateRunnable = runnable
        window.decorView.post(runnable)
    }

    private fun qualifyAfterFiveSeconds() {
        if (viewQualificationJob?.isActive == true || viewQualified) return
        viewQualificationJob = lifecycleScope.launch {
            while (!viewQualified && !isFinishing && !isDestroyed) {
                // Count only while the media is genuinely playing. A seek or
                // a paused player must never qualify a view by itself.
                val current = player
                if (viewSessionId != null && current?.isPlaying == true &&
                    current.currentPosition >= minimumWatchSeconds * 1000L) {
                    qualifyView()
                    return@launch
                }
                kotlinx.coroutines.delay(500)
            }
        }
    }

    private fun qualifyView() {
        val sessionId = viewSessionId ?: return
        if (viewQualified || viewQualificationInFlight) return
        viewQualificationInFlight = true
        sendQualifyRequest(sessionId, viewQualificationAttempts)
    }

    private fun sendQualifyRequest(sessionId: String, attempt: Int) {
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val body = JSONObject().put("viewToken", viewToken).toString().toRequestBody("application/json".toMediaType())
                val request = Request.Builder()
                    .url("${BuildConfig.BACKEND_URL}/api/views/${Uri.encode(sessionId)}/qualify")
                    .post(body)
                    .build()
                apiClient.newCall(request).execute().use { response ->
                    val responseBody = response.body?.string().orEmpty()
                    val responseJson = try { JSONObject(responseBody) } catch (_: Exception) { JSONObject() }
                    if (response.isSuccessful) {
                        Log.d(TAG, "View qualification response: ${response.code}")
                        withContext(Dispatchers.Main) {
                            // Backend is authoritative: counted, duplicate and
                            // filtered are all terminal outcomes for a session.
                            viewQualified = true
                            viewQualificationInFlight = false
                        }
                    } else if (response.code == 400 && responseJson.optString("code") == "WATCH_TIME_NOT_REACHED") {
                        val retrySeconds = responseJson.optInt("retryAfterSeconds", 2).coerceIn(1, 10)
                        withContext(Dispatchers.Main) { viewQualificationInFlight = false }
                        kotlinx.coroutines.delay(retrySeconds * 1000L)
                        withContext(Dispatchers.Main) {
                            if (!viewQualified && !isFinishing && !isDestroyed) {
                                qualifyAfterFiveSeconds()
                            }
                        }
                    } else if (attempt < 3) {
                        Log.w(TAG, "View qualification unsuccessful (${response.code}), retrying attempt ${attempt + 1}")
                        withContext(Dispatchers.Main) {
                            viewQualificationInFlight = false
                            viewQualificationAttempts = attempt + 1
                        }
                        kotlinx.coroutines.delay(3_000L * (attempt + 1))
                        if (!isFinishing && !isDestroyed) {
                            withContext(Dispatchers.Main) { qualifyAfterFiveSeconds() }
                        }
                    } else {
                        withContext(Dispatchers.Main) { viewQualificationInFlight = false }
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "View qualification failed", error)
                if (attempt < 3) {
                    withContext(Dispatchers.Main) {
                        viewQualificationInFlight = false
                        viewQualificationAttempts = attempt + 1
                    }
                    kotlinx.coroutines.delay(3_000L * (attempt + 1))
                    if (!isFinishing && !isDestroyed) {
                        withContext(Dispatchers.Main) { qualifyAfterFiveSeconds() }
                    }
                } else {
                    withContext(Dispatchers.Main) { viewQualificationInFlight = false }
                }
            }
        }
    }

    private fun updateVideoMetaDetails() {
        tvVideoMetaDetails.text = resolvedVideoTitle
    }

    /**
     * Fallback: use the backend-resolved HLS URL in the system WebView.
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun fallbackToWebView() {
        usingWebView = true
        val vid = videoId ?: return

        Log.d(TAG, "Using WebView fallback for video: $vid")

        // Hide ExoPlayer views, show WebView
        playerView.visibility = View.GONE
        fullscreenPlayerContainer.visibility = View.GONE
        btnFullscreen.visibility = View.GONE
        webViewPlayer.visibility = View.VISIBLE
        btnTopBack.visibility = View.VISIBLE
        loadingOverlay.visibility = View.VISIBLE

        // Configure WebView
        webViewPlayer.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            loadWithOverviewMode = true
            useWideViewPort = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        webViewPlayer.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                loadingOverlay.visibility = View.GONE
                webViewPlayer.visibility = View.VISIBLE
            }

            override fun onReceivedError(
                view: WebView?,
                request: android.webkit.WebResourceRequest?,
                error: android.webkit.WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    showError("Failed to load video: ${error?.description ?: "Network error"}")
                }
            }
        }

        // WebView fullscreen handling
        webViewPlayer.webChromeClient = object : WebChromeClient() {
            private var customView: View? = null
            private var customViewCallback: CustomViewCallback? = null

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                customView = view
                customViewCallback = callback
                isFullscreen = true

                adBannerContainerTop.visibility = View.GONE
                // Player banner removed for compliance

                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                hideSystemBars()

                val rootLayout = findViewById<FrameLayout>(R.id.rootLayout)
                rootLayout.addView(view)
                mainContent.visibility = View.GONE
            }

            override fun onHideCustomView() {
                isFullscreen = false

                adBannerContainerTop.visibility = View.VISIBLE
                // Player banner removed for compliance

                val rootLayout = findViewById<FrameLayout>(R.id.rootLayout)
                customView?.let { rootLayout.removeView(it) }
                mainContent.visibility = View.VISIBLE
                customView = null

                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                showSystemBars()

                customViewCallback?.onCustomViewHidden()
                customViewCallback = null
            }
        }

        val streamUrl = remoteHlsUrl ?: run {
            showError("Video stream URL is unavailable.")
            return
        }

        val html = """
            <!DOCTYPE html>
            <html>
            <head>
                <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
                <style>
                    * { margin: 0; padding: 0; box-sizing: border-box; }
                    html, body { width: 100%; height: 100%; background: #000; overflow: hidden; }
                    .video-container {
                        position: relative;
                        width: 100%;
                        padding-bottom: 56.25%;
                        height: 0;
                        overflow: hidden;
                    }
                    video {
                        position: absolute;
                        top: 0;
                        left: 0;
                        width: 100%;
                        height: 100%;
                        border: none;
                    }
                </style>
            </head>
            <body>
                <div class="video-container">
                    <video src="$streamUrl" autoplay controls playsinline></video>
                </div>
            </body>
            </html>
        """.trimIndent()

        webViewPlayer.loadDataWithBaseURL(
            backendOrigin,
            html,
            "text/html",
            "UTF-8",
            null
        )
    }

    /**
     * Enter fullscreen mode — player covers the entire display (ExoPlayer only)
     */
    private fun enterFullscreen() {
        if (usingWebView) return // WebView handles its own fullscreen

        isFullscreen = true

        // Switch player to fullscreen view
        playerView.player = null
        playerViewFullscreen.player = player
        playerViewFullscreen.resizeMode = resizeModes[currentResizeModeIndex]
        setupAdvanceControls(playerViewFullscreen)

        // Show fullscreen container, hide main content and sticky ads
        fullscreenPlayerContainer.visibility = View.VISIBLE
        mainContent.visibility = View.GONE
        adBannerContainerTop.visibility = View.GONE
        AdComponents.pauseAdViews(adBannerContainerTop)
        if (::mrecPlayerContainer.isInitialized) {
            AdComponents.pauseAdViews(mrecPlayerContainer)
        }

        // Go landscape
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE

        // Hide system bars for true immersive fullscreen
        hideSystemBars()
    }

    /**
     * Exit fullscreen mode — return to normal portrait layout
     */
    private fun exitFullscreen() {
        if (usingWebView) return

        isFullscreen = false

        // Switch player back to normal view
        playerViewFullscreen.player = null
        playerView.player = player
        playerView.resizeMode = resizeModes[currentResizeModeIndex]
        setupAdvanceControls(playerView)

        // Show main content and sticky ads, hide fullscreen container
        mainContent.visibility = View.VISIBLE
        adBannerContainerTop.visibility = View.VISIBLE
        fullscreenPlayerContainer.visibility = View.GONE
        AdComponents.resumeAdViews(adBannerContainerTop)
        if (::mrecPlayerContainer.isInitialized) {
            AdComponents.resumeAdViews(mrecPlayerContainer)
        }

        // Back to portrait
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED

        // Show system bars
        showSystemBars()
    }

    /**
     * Hide system bars for immersive fullscreen
     */
    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    /**
     * Show system bars when exiting fullscreen
     */
    private fun showSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, true)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.show(WindowInsetsCompat.Type.systemBars())
    }

    private fun showError(message: String) {
        loadingOverlay.visibility = View.GONE
        playerView.visibility = View.GONE
        webViewPlayer.visibility = View.GONE
        errorOverlay.visibility = View.VISIBLE
        btnTopBack.visibility = View.VISIBLE
        tvErrorMessage.text = message
    }

    private fun copyShareLink(url: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        if (clipboard == null) {
            Toast.makeText(this, "Unable to copy link", Toast.LENGTH_SHORT).show()
            return
        }
        clipboard.setPrimaryClip(ClipData.newPlainText("NightBox video link", url))
        Toast.makeText(this, "Link copied", Toast.LENGTH_SHORT).show()
    }

    private fun launchShareIntent(url: String) {
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_SUBJECT, "NightBox Video")
            putExtra(Intent.EXTRA_TEXT, url)
        }
        startActivity(Intent.createChooser(shareIntent, "Share via"))
    }

    private fun shareVideo() {
        val vid = videoId ?: return
        val shareUrl = "$backendOrigin/watch/$vid${linkSlug?.let { "?link=${Uri.encode(it)}" } ?: ""}"
        AlertDialog.Builder(this)
            .setTitle("Share video")
            .setPositiveButton("Copy link") { _, _ -> copyShareLink(shareUrl) }
            .setNegativeButton("Share") { _, _ -> launchShareIntent(shareUrl) }
            .setNeutralButton("Cancel", null)
            .show()
    }

    private fun startManualDownload() {
        val url = downloadUrl
        if (url.isNullOrBlank()) {
            Toast.makeText(this, "Download is not available yet", Toast.LENGTH_SHORT).show()
            return
        }

        val safeTitle = resolvedVideoTitle
            .replace(Regex("[^a-zA-Z0-9._-]+"), "_")
            .trim('_')
            .ifBlank { "nightbox_video" }

        try {
            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle("$safeTitle.mp4")
                setDescription("Downloading from NightBox")
                setMimeType("video/mp4")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setAllowedOverMetered(true)
                setAllowedOverRoaming(false)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "$safeTitle.mp4")
            }
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            manager.enqueue(request)
            Toast.makeText(this, "Download started. Check Downloads.", Toast.LENGTH_LONG).show()
        } catch (error: Exception) {
            Log.e(TAG, "Manual download failed", error)
            Toast.makeText(this, "Unable to start download", Toast.LENGTH_LONG).show()
        }
    }

    private fun openTelegram() {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://t.me/nightboxupdate"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(this, "Could not open Telegram", Toast.LENGTH_SHORT).show()
        }
    }

    // ──────────────────────────────────────────────
    // AdMob Integration
    // ──────────────────────────────────────────────

    private fun loadBannerAdWhenReady(container: FrameLayout) {
        if (NightBoxApp.adsInitialized) {
            loadBannerAd(container)
        } else {
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                loadBannerAdWhenReady(container)
            }, 500)
        }
    }

    private fun loadBannerAd(container: FrameLayout) {
        // video player banner: ca-app-pub-2964717174761820/7251270834
        AdComponents.loadSmartCollapsibleBanner(
            this,
            container,
            isTop = true,
            adUnitId = AdManager.BANNER_HOME_VIDEO_PLAYER,
            screenKey = "video_player",
            onLoaded = {
                bannerAdView = container.getChildAt(0) as? com.google.android.gms.ads.AdView
            }
        )
    }

    private fun loadMrecAdUnderPlayer() {
        if (!::mrecPlayerContainer.isInitialized) return
        // merc video player: ca-app-pub-2964717174761820/3409649938
        AdComponents.loadMrecAd(
            this,
            mrecPlayerContainer,
            adUnitId = AdManager.MREC_VIDEO_PLAYER
        )
    }

    // ──────────────────────────────────────────────
    // Advance Player Control & Gesture Engine
    // ──────────────────────────────────────────────

    private fun showHud(message: String) {
        tvHudText.text = message
        tvHudTextFullscreen.text = message
        hudOverlay.visibility = View.VISIBLE
        hudOverlayFullscreen.visibility = View.VISIBLE

        hudDismissRunnable?.let { window.decorView.removeCallbacks(it) }
        val dismiss = Runnable {
            hudOverlay.visibility = View.GONE
            hudOverlayFullscreen.visibility = View.GONE
        }
        hudDismissRunnable = dismiss
        window.decorView.postDelayed(dismiss, 1200L)
    }

    private fun cycleAspectRatio() {
        currentResizeModeIndex = (currentResizeModeIndex + 1) % resizeModes.size
        val mode = resizeModes[currentResizeModeIndex]
        val label = resizeModeLabels[currentResizeModeIndex]
        playerView.resizeMode = mode
        playerViewFullscreen.resizeMode = mode
        showHud("Aspect: $label")
    }

    private fun cyclePlaybackSpeed() {
        currentSpeedIndex = (currentSpeedIndex + 1) % playbackSpeeds.size
        val speed = playbackSpeeds[currentSpeedIndex]
        player?.playbackParameters = PlaybackParameters(speed)
        speedBeforeFastForward = speed
        val text = "${speed}x"
        showHud("Speed: $text")
    }

    private fun showSettingsDialog() {
        val options = arrayOf(
            "Playback Speed (${playbackSpeeds[currentSpeedIndex]}x)",
            "Aspect Ratio (${resizeModeLabels[currentResizeModeIndex]})"
        )
        AlertDialog.Builder(this)
            .setTitle("Player Settings")
            .setItems(options) { _, which ->
                when (which) {
                    0 -> showSpeedSelectionDialog()
                    1 -> cycleAspectRatio()
                }
            }
            .show()
    }

    private fun showSpeedSelectionDialog() {
        val labels = playbackSpeeds.map { "${it}x" }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("Playback Speed")
            .setSingleChoiceItems(labels, currentSpeedIndex) { dialog, which ->
                currentSpeedIndex = which
                val speed = playbackSpeeds[currentSpeedIndex]
                player?.playbackParameters = PlaybackParameters(speed)
                speedBeforeFastForward = speed
                showHud("Speed: ${speed}x")
                dialog.dismiss()
            }
            .show()
    }

    private fun setupAdvanceControls(pv: PlayerView) {
        val bindListeners = {
            pv.findViewById<View>(R.id.exo_settings)?.setOnClickListener {
                showSettingsDialog()
            }
            pv.findViewById<View>(R.id.btnBackOverlay)?.setOnClickListener {
                handleBackNavigation()
            }
            pv.findViewById<androidx.media3.ui.DefaultTimeBar>(androidx.media3.ui.R.id.exo_progress)?.addListener(object : androidx.media3.ui.TimeBar.OnScrubListener {
                override fun onScrubStart(timeBar: androidx.media3.ui.TimeBar, position: Long) {
                    vibrateTick()
                }
                override fun onScrubMove(timeBar: androidx.media3.ui.TimeBar, position: Long) {}
                override fun onScrubStop(timeBar: androidx.media3.ui.TimeBar, position: Long, canceled: Boolean) {
                    vibrateTick()
                    if (!canceled) {
                        player?.seekTo(position)
                    }
                }
            })
        }

        pv.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
            if (visibility == View.VISIBLE) {
                bindListeners()
            }
        })
        pv.post {
            bindListeners()
        }
    }

    private fun startIndexingFragments(mediaUrl: String) {
        // Disabled: Media3 uses HLS segments or HTTP byte ranges when seeking.
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupAdvanceGestures(view: PlayerView) {
        val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager

        val gestureDetector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDoubleTap(e: MotionEvent): Boolean {
                val width = view.width.toFloat()
                if (width <= 0f) return false
                val currentPos = player?.currentPosition ?: 0L
                val duration = player?.duration ?: 0L
                vibrateTick()
                if (e.x < width / 2) {
                    val target = (currentPos - 10_000L).coerceAtLeast(0L)
                    player?.seekTo(target)
                    showHud("-10s ⏪")
                } else {
                    val maxSeek = if (duration > 0L) duration else currentPos + 10_000L
                    val target = (currentPos + 10_000L).coerceAtMost(maxSeek)
                    player?.seekTo(target)
                    showHud("+10s ⏩")
                }
                return true
            }

            override fun onLongPress(e: MotionEvent) {
                val currentPlayer = player ?: return
                if (!isTemporaryFastForward) {
                    speedBeforeFastForward = currentPlayer.playbackParameters.speed
                    currentPlayer.playbackParameters = PlaybackParameters(2.0f)
                    isTemporaryFastForward = true
                    showHud("2X Speed >>")
                }
            }

            override fun onScroll(
                e1: MotionEvent?,
                e2: MotionEvent,
                distanceX: Float,
                distanceY: Float
            ): Boolean {
                if (e1 == null) return false
                val width = view.width.toFloat()
                val height = view.height.toFloat()
                if (width <= 0f || height <= 0f) return false

                if (kotlin.math.abs(distanceY) > kotlin.math.abs(distanceX)) {
                    val delta = distanceY / height

                    if (e1.x < width / 2) {
                        // Left side: Brightness
                        val lp = window.attributes
                        val currentBrightness = if (lp.screenBrightness < 0f) 0.5f else lp.screenBrightness
                        val newBrightness = (currentBrightness + delta).coerceIn(0.05f, 1.0f)
                        lp.screenBrightness = newBrightness
                        window.attributes = lp
                        showHud("Brightness: ${(newBrightness * 100).toInt()}% ☀️")
                        return true
                    } else {
                        // Right side: Volume
                        audioManager?.let { am ->
                            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                            val curVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
                            val step = (delta * maxVol * 1.5f).toInt()
                            if (step != 0) {
                                val targetVol = (curVol + step).coerceIn(0, maxVol)
                                am.setStreamVolume(AudioManager.STREAM_MUSIC, targetVol, 0)
                                showHud("Volume: ${(targetVol * 100 / maxVol)}% 🔊")
                            }
                        }
                        return true
                    }
                }
                return false
            }
        })

        view.setOnTouchListener { _, event ->
            // Let bottom controls (seekbar and under-bar) handle touches cleanly without interference
            if (view.isControllerFullyVisible && event.y > (view.height - 180)) {
                return@setOnTouchListener false
            }
            val handled = gestureDetector.onTouchEvent(event)
            if (event.action == MotionEvent.ACTION_UP || event.action == MotionEvent.ACTION_CANCEL) {
                if (isTemporaryFastForward) {
                    player?.playbackParameters = PlaybackParameters(speedBeforeFastForward)
                    isTemporaryFastForward = false
                    showHud("Speed: ${speedBeforeFastForward}x")
                }
            }
            handled
        }
    }

    // ──────────────────────────────────────────────
    // Player lifecycle
    // ──────────────────────────────────────────────

    private fun releasePlayer() {
        indexingCall?.cancel()
        indexingJob?.cancel()
        indexingCall = null
        indexingJob = null
        durationUpdateRunnable?.let { window.decorView.removeCallbacks(it) }
        durationUpdateRunnable = null
        hudDismissRunnable?.let { window.decorView.removeCallbacks(it) }
        hudDismissRunnable = null
        player?.let {
            it.stop()
            it.clearMediaItems()
            it.release()
        }
        player = null
    }

    override fun onPause() {
        super.onPause()
        AdManager.setAdsMuted(false)
        shouldResumePlayback = player?.playWhenReady ?: true
        player?.pause()
        if (usingWebView) webViewPlayer.onPause()
        AdComponents.pauseAdViews(adBannerContainerTop)
        if (::mrecPlayerContainer.isInitialized) {
            AdComponents.pauseAdViews(mrecPlayerContainer)
        }
    }

    override fun onResume() {
        super.onResume()
        AdManager.setAdsMuted(true)
        SecurityUtil.checkVpn(this)
        if (shouldResumePlayback) {
            player?.playWhenReady = true
            player?.play()
        }
        if (usingWebView) webViewPlayer.onResume()
        if (!isFullscreen) {
            AdComponents.resumeAdViews(adBannerContainerTop)
            if (::mrecPlayerContainer.isInitialized) {
                AdComponents.resumeAdViews(mrecPlayerContainer)
            }
        }
        if (adBannerContainerTop.childCount == 0 || (bannerAdView != null && AdManager.canRequestCollapsible("video_player"))) {
            loadBannerAd(adBannerContainerTop)
        }
    }

    override fun onDestroy() {
        AdManager.setAdsMuted(false)
        releasePlayer()
        AdComponents.destroyAdViews(adBannerContainerTop)
        if (::mrecPlayerContainer.isInitialized) {
            AdComponents.destroyAdViews(mrecPlayerContainer)
        }
        bannerAdView = null
        if (usingWebView) webViewPlayer.destroy()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putLong("player_position_ms", player?.currentPosition ?: 0L)
        outState.putBoolean("player_play_when_ready", player?.playWhenReady ?: true)
        super.onSaveInstanceState(outState)
    }

    private fun handleBackNavigation() {
        if (isFullscreen) {
            if (usingWebView) {
                webViewPlayer.evaluateJavascript("document.exitFullscreen();", null)
            } else {
                exitFullscreen()
            }
            return
        }
        if (usingWebView && webViewPlayer.canGoBack()) {
            webViewPlayer.goBack()
            return
        }
        // Stop immediately so no HLS segment request continues after Back.
        if (usingWebView) webViewPlayer.stopLoading()
        releasePlayer()
        finish()
    }

    override fun onStop() {
        super.onStop()
        if (isFinishing) releasePlayer()
    }
}
