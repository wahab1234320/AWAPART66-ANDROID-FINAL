
package id.co.awapart66.app

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.WebResourceError
import android.webkit.WebResourceResponse
import android.widget.ProgressBar
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import android.widget.LinearLayout
import android.widget.TextView
import android.graphics.Color
import android.view.Gravity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowCompat
import android.app.AlertDialog
import androidx.activity.ComponentActivity

class MainActivity : ComponentActivity() {

    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private lateinit var webView: WebView
    private lateinit var nav: LinearLayout
    private lateinit var header: TextView
    private lateinit var offline: TextView
    private lateinit var progress: ProgressBar

    private val handler = Handler(Looper.getMainLooper())
    private var failed = false

    private val host = "awapart66.com"
    private val homeUrl = "https://awapart66.com/portal.html"
    private val customerUrl = "https://awapart66.com/customer.html"

    private val navy = Color.rgb(17, 29, 51)
    private val gold = Color.rgb(198, 154, 66)

    private val uploadRequest = 6102
    private var fcmToken = ""

    private fun dp(n: Int) =
        (n * resources.displayMetrics.density + 0.5f).toInt()

    private lateinit var landing: android.widget.ScrollView
    private var checking = false
    private var downloadId = -1L
    private val prefs by lazy { getSharedPreferences("aw66_ui", MODE_PRIVATE) }
    private val apkUrl = "https://awapart66.com/download/awapart66.apk"

    private fun openHome() {
        webView.visibility = View.GONE
        progress.visibility = View.GONE
        offline.visibility = View.GONE
        header.visibility = View.GONE
        landing.visibility = View.VISIBLE
    }

    private fun enter(url: String, role: String) {
        prefs.edit().putString("last_role", role).apply()
        landing.visibility = View.GONE
        webView.visibility = View.VISIBLE
        webView.loadUrl(url)
    }

    private fun makeLanding(): android.widget.ScrollView {
        val scroll = android.widget.ScrollView(this).apply { isFillViewport = true }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(24), dp(24), dp(24))
            gravity = Gravity.CENTER_HORIZONTAL
        }
        fun label(value: String, size: Float, color: Int) {
            panel.addView(TextView(this).apply {
                text = value; textSize = size; setTextColor(color)
                gravity = Gravity.CENTER; setPadding(0, dp(8), 0, dp(8))
            }, LinearLayout.LayoutParams(-1, -2))
        }
        fun action(value: String, primary: Boolean = false, click: () -> Unit) {
            panel.addView(android.widget.Button(this).apply {
                text = value; isAllCaps = false; textSize = 16f
                setTextColor(if (primary) navy else Color.WHITE)
                background = android.graphics.drawable.GradientDrawable().apply {
                    setColor(if (primary) gold else Color.rgb(35, 50, 77)); cornerRadius = dp(14).toFloat()
                }
                setOnClickListener { click() }
            }, LinearLayout.LayoutParams(-1, dp(58)).apply { topMargin = dp(12) })
        }
        panel.addView(android.widget.ImageView(this).apply { setImageResource(R.drawable.logo); scaleType = android.widget.ImageView.ScaleType.FIT_CENTER }, LinearLayout.LayoutParams(dp(88), dp(88)))
        label("AWAPART 66 PRO", 28f, gold)
        label("Hunian nyaman, mudah dan terpercaya", 16f, Color.WHITE)
        label("Harian • Mingguan • Bulanan", 14f, Color.LTGRAY)
        action("Cari Apartemen • Customer", true) { enter(customerUrl, "Customer") }
        action("Owner Property") { enter(homeUrl, "Owner") }
        action("Admin & Super Admin") { enter(homeUrl, "Admin") }
        label("Akses terakhir: " + (prefs.getString("last_role", "-") ?: "-"), 13f, Color.LTGRAY)
        action("Periksa pembaruan") { checkUpdate(true) }
        action("Aktifkan Notifikasi") { enableNotifications() }
        action("Bantuan WhatsApp") { try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/6285785402106"))) } catch (_: Exception) {} }
        label("Anda nyaman kami senang", 15f, gold)
        label("PT AWAPART SUKSES BERSAMA • " + (packageManager.getPackageInfo(packageName, 0).versionName ?: ""), 12f, Color.LTGRAY)
        scroll.addView(panel)
        return scroll
    }

    private fun enableNotifications() {
        val manager = getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED &&
            shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS)) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 6601)
            return
        }
        if (android.os.Build.VERSION.SDK_INT >= 24 && manager.areNotificationsEnabled()) {
            Toast.makeText(this, "Notifikasi sudah aktif", Toast.LENGTH_SHORT).show()
            return
        }
        val intent = if (android.os.Build.VERSION.SDK_INT >= 26) {
            Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName)
        } else {
            Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + packageName))
        }
        startActivity(intent)
    }

    private fun checkUpdate(manual: Boolean = false) {
        if (checking) return
        checking = true
        Thread {
            var latest = 0
            var error = false
            try {
                val c = java.net.URL("https://awapart66.com/download/version.json").openConnection() as javax.net.ssl.HttpsURLConnection
                try {
                    c.connectTimeout = 7000; c.readTimeout = 7000; c.instanceFollowRedirects = false
                    check(c.responseCode == 200)
                    val data = c.inputStream.bufferedReader().use { it.readText() }
                    latest = org.json.JSONObject(data).getInt("versionCode")
                } finally { c.disconnect() }
            } catch (_: Exception) { error = true }
            runOnUiThread {
                checking = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (latest > packageManager.getPackageInfo(packageName, 0).versionCode) AlertDialog.Builder(this)
                    .setTitle("Pembaruan tersedia")
                    .setMessage("Versi terbaru AWAPART 66 tersedia. Unduh dan pasang pembaruan resmi.")
                    .setPositiveButton("Update sekarang") { _, _ -> downloadUpdate() }
                    .setNegativeButton("Nanti saja", null).show()
                else if (manual) Toast.makeText(this, if (error) "Gagal memeriksa versi. Coba lagi." else "Aplikasi sudah terbaru", Toast.LENGTH_LONG).show()
            }
        }.start()
    }

    private fun downloadUpdate() {
        try {
            val manager = getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager
            val request = android.app.DownloadManager.Request(Uri.parse(apkUrl))
                .setTitle("AWAPART 66 PRO")
                .setDescription("Pembaruan aplikasi resmi")
                .setMimeType("application/vnd.android.package-archive")
                .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS, "awapart66-" + System.currentTimeMillis() + ".apk")
            downloadId = manager.enqueue(request)
            Toast.makeText(this, "Unduhan dimulai. Lihat progres di notifikasi Android.", Toast.LENGTH_LONG).show()
        } catch (_: Exception) {
            Toast.makeText(this, "Unduhan gagal. Coba lagi melalui Periksa pembaruan.", Toast.LENGTH_LONG).show()
        }
    }

    private val pushSync = object : Runnable {

        override fun run() {

            val uri = Uri.parse(webView.url ?: "")

            if (
                uri.scheme == "https" &&
                uri.host == host &&
                uri.port in listOf(-1, 443) &&
                uri.path in listOf(
                    "/portal.html",
                    "/customer.html"
                )
            ) {

                val t = org.json.JSONObject.quote(fcmToken)

                webView.evaluateJavascript(
                    """
                    (async()=>{
                        if(location.origin!=='https://awapart66.com')return;

                        const device=$t;
                        if(!device)return;

                        let a;

                        try{
                            a=location.pathname.includes('customer')
                            ?{
                                role:'customer',
                                token:localStorage.getItem('aw66.customer')
                            }
                            :JSON.parse(
                                localStorage.getItem(
                                    'aw66.portal.'+
                                    (
                                        new URLSearchParams(location.search)
                                        .get('access')||'default'
                                    )
                                )||'null'
                            );
                        }catch{return}

                        if(!a?.token)return;

                        if(!['admin','owner','customer'].includes(a.role))return;

                        const panel=document.getElementById(
                            a.role==='customer'
                            ?'accountDashboard'
                            :'appPanel'
                        );

                        if(!panel||panel.hidden||
                            panel.classList.contains('hidden'))return;

                        const key=a.token+'|'+device;

                        if(window.__awPushKey===key||
                            window.__awPushBusy)return;

                        window.__awPushBusy=true;

                        try{
                            const r=await fetch(
                                '/api/'+a.role+'/push/register',
                                {
                                    method:'POST',
                                    headers:{
                                        Authorization:'Bearer '+a.token,
                                        'Content-Type':'application/json'
                                    },
                                    body:JSON.stringify({
                                        token:device
                                    })
                                }
                            );

                            if(r.ok)window.__awPushKey=key;

                        }finally{
                            window.__awPushBusy=false;
                        }

                    })().catch(()=>{})
                    """.trimIndent(),
                    null
                )
            }

            handler.postDelayed(this, 5000)
        }
    }

    override fun onResume() {
        super.onResume()

        com.google.firebase.messaging.FirebaseMessaging
            .getInstance()
            .token
            .addOnSuccessListener {
                fcmToken = it
            }

        handler.removeCallbacks(pushSync)
        handler.post(pushSync)
        checkUpdate()
    }

    override fun onPause() {
        handler.removeCallbacks(pushSync)
        super.onPause()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {

        super.onCreate(savedInstanceState)

        val notificationManager = getSystemService(
            android.content.Context.NOTIFICATION_SERVICE
        ) as android.app.NotificationManager

        if (android.os.Build.VERSION.SDK_INT >= 26) {

            val channel = android.app.NotificationChannel(
                "awapart_notifications",
                "AWAPART 66 Notifications",
                android.app.NotificationManager.IMPORTANCE_HIGH
            )

            channel.enableVibration(true)

            notificationManager.createNotificationChannel(channel)
        }

        if (
            !prefs.getBoolean("notification_prompt_requested", false) &&
            android.os.Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(
                android.Manifest.permission.POST_NOTIFICATIONS
            ) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            prefs.edit().putBoolean("notification_prompt_requested", true).apply()
            requestPermissions(
                arrayOf(
                    android.Manifest.permission.POST_NOTIFICATIONS
                ),
                6601
            )
        }

        webView = WebView(this)

        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.cacheMode =
            android.webkit.WebSettings.LOAD_NO_CACHE

        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = true

        webView.settings.mixedContentMode =
            android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW

        webView.settings.javaScriptCanOpenWindowsAutomatically = false
        webView.settings.allowFileAccessFromFileURLs = false
        webView.settings.allowUniversalAccessFromFileURLs = false
        webView.settings.setSupportMultipleWindows(false)

        android.webkit.CookieManager
            .getInstance()
            .setAcceptThirdPartyCookies(webView, false)

        if (android.os.Build.VERSION.SDK_INT >= 26) {
            webView.settings.safeBrowsingEnabled = true
        }

        WebView.setWebContentsDebuggingEnabled(false)

        webView.webViewClient = object : WebViewClient() {

            override fun onPageFinished(
                view: WebView,
                url: String
            ) {
                super.onPageFinished(view, url)

                if (Uri.parse(url).host != host || failed) return

                progress.visibility = View.GONE
            }

            override fun onPageStarted(
                view: WebView,
                url: String,
                favicon: android.graphics.Bitmap?
            ) {
                failed = false
                nav.visibility = View.GONE
                header.visibility = View.GONE
                offline.visibility = View.GONE
                progress.visibility = if (landing.visibility == View.VISIBLE) View.GONE else View.VISIBLE
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: android.webkit.SslErrorHandler,
                error: android.net.http.SslError
            ) {
                handler.cancel()
                showOffline()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    showOffline()
                }
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                if (
                    request.isForMainFrame &&
                    errorResponse.statusCode >= 400
                ) {
                    showOffline()
                }
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {

                val uri = request.url

                if (
                    uri.scheme == "https" &&
                    uri.host == host &&
                    uri.port in listOf(-1, 443)
                ) {
                    return false
                }

                if (!request.isForMainFrame ||
                    !request.hasGesture()) {
                    return true
                }

                Toast.makeText(
                    this@MainActivity,
                    "Tautan eksternal dibuka melalui browser.",
                    Toast.LENGTH_SHORT
                ).show()

                if (
                    uri.scheme == "https" ||
                    uri.scheme == "mailto"
                ) {
                    try {
                        startActivity(
                            Intent(Intent.ACTION_VIEW, uri)
                        )
                    } catch (
                        _: android.content.ActivityNotFoundException
                    ) {}
                }

                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {

                uploadCallback?.onReceiveValue(null)
                uploadCallback = filePathCallback

                val intent = Intent(
                    Intent.ACTION_OPEN_DOCUMENT
                ).apply {

                    addCategory(Intent.CATEGORY_OPENABLE)

                    type = "*/*"

                    putExtra(
                        Intent.EXTRA_MIME_TYPES,
                        arrayOf(
                            "image/jpeg",
                            "image/png",
                            "image/webp",
                            "application/pdf"
                        )
                    )
                }

                try {
                    startActivityForResult(
                        intent,
                        uploadRequest
                    )
                } catch (
                    _: android.content.ActivityNotFoundException
                ) {
                    uploadCallback?.onReceiveValue(null)
                    uploadCallback = null
                }

                return true
            }
        }

        WindowCompat.setDecorFitsSystemWindows(
            window,
            false
        )

        WindowCompat.getInsetsController(
            window,
            window.decorView
        ).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(navy)
        }

        ViewCompat.setOnApplyWindowInsetsListener(
            layout
        ) { v, insets ->

            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime()
            )

            v.setPadding(
                bars.left,
                bars.top,
                bars.right,
                bars.bottom
            )

            insets
        }

        header = TextView(this).apply {

            text = "AWAPART 66  •  APARTMENT RENTAL"

            setTextColor(gold)
            textSize = 13f
            gravity = Gravity.CENTER_VERTICAL

            setPadding(dp(16), 0, dp(16), 0)

            setTypeface(
                null,
                android.graphics.Typeface.BOLD
            )
        }

        layout.addView(
            header,
            LinearLayout.LayoutParams(-1, dp(44))
        )

        header.visibility = View.GONE

        progress = ProgressBar(
            this,
            null,
            android.R.attr.progressBarStyleHorizontal
        ).apply {
            isIndeterminate = true
        }

        layout.addView(
            progress,
            LinearLayout.LayoutParams(-1, dp(3))
        )

        offline = TextView(this).apply {

            text = "Koneksi bermasalah. Ketuk untuk mencoba lagi."

            setTextColor(gold)
            gravity = Gravity.CENTER

            setPadding(
                dp(20),
                dp(24),
                dp(20),
                dp(24)
            )

            visibility = View.GONE

            setOnClickListener {
                webView.reload()
            }
        }

        layout.addView(offline)

        landing = makeLanding()
        landing.visibility = View.GONE
        layout.addView(landing, LinearLayout.LayoutParams(-1, 0, 1f))

        layout.addView(
            webView,
            LinearLayout.LayoutParams(-1, 0, 1f)
        )

        nav = LinearLayout(this).apply {
            setBackgroundColor(navy)
        }

        nav.visibility = View.GONE

        layout.addView(nav)

        setContentView(layout)

        ViewCompat.requestApplyInsets(layout)

        if (
            savedInstanceState == null ||
            webView.restoreState(savedInstanceState) == null
        ) {
            openHome()
        }
    }

    private fun jump(id: String) {

        val quoted = org.json.JSONObject.quote(id)

        webView.evaluateJavascript(
            "document.getElementById($quoted)?.scrollIntoView({behavior:'smooth'})",
            null
        )
    }

    private fun showOffline() {

        if (landing.visibility == View.VISIBLE) return

        failed = true

        nav.visibility = View.GONE
        header.visibility = View.GONE
        progress.visibility = View.GONE
        offline.visibility = View.VISIBLE
    }

    override fun onDestroy() {

        handler.removeCallbacks(pushSync)

        uploadCallback?.onReceiveValue(null)
        uploadCallback = null

        webView.destroy()

        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {

        webView.saveState(outState)

        super.onSaveInstanceState(outState)
    }

    @Deprecated("Retained for WebView file chooser compatibility")
    override fun onActivityResult(
        requestCode: Int,
        resultCode: Int,
        data: Intent?
    ) {

        super.onActivityResult(
            requestCode,
            resultCode,
            data
        )

        if (requestCode == uploadRequest) {

            val result = if (resultCode == RESULT_OK) {
                data?.data?.let { arrayOf(it) }
            } else {
                null
            }

            uploadCallback?.onReceiveValue(result)
            uploadCallback = null
        }
    }

    @Deprecated("Use Android back dispatcher in a future update")
    override fun onBackPressed() {

        if (landing.visibility == View.VISIBLE) {
            super.onBackPressed()
        } else if (webView.canGoBack()) {
            webView.goBack()
        } else {
            openHome()
        }
    }
}
