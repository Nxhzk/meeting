package com.jieshitong.meeting

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.LinearProgressIndicator
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * App 内自动更新：打开 App 时看一眼服务器上的 app/version.json，有新版本就弹窗，
 * 点「更新」下载安装包、校验 sha256，交给系统安装（签名不同的包系统会拒绝安装）。
 *
 * 只从会议网站本身下载；第一次更新时系统会让用户允许本 App「安装未知应用」。
 */
class AppUpdater(private val activity: AppCompatActivity, private val busy: () -> Boolean) {
    private data class Release(val code: Int, val name: String, val notes: String, val url: String,
                               val sha256: String, val size: Long, val force: Boolean)

    private val main = Handler(Looper.getMainLooper())
    private val prefs = activity.getSharedPreferences("updater", AppCompatActivity.MODE_PRIVATE)
    private var checking = false
    private var waitingForInstallPermission: Release? = null
    private var dialog: AlertDialog? = null

    /** 打开或回到 App 时调用：最多每 6 小时查一次；录音中不打扰。 */
    fun checkSoon() {
        waitingForInstallPermission?.let { release ->
            // 刚从「安装未知应用」设置页回来
            waitingForInstallPermission = null
            if (canInstall()) download(release)
            return
        }
        if (checking || busy() || dialog?.isShowing == true) return
        val last = prefs.getLong("checkedAt", 0)
        if (System.currentTimeMillis() - last < CHECK_EVERY_MS) return
        checking = true
        Thread {
            val release = try { fetch() } catch (error: Exception) { Log.w(TAG, "update check failed", error); null }
            main.post {
                checking = false
                prefs.edit().putLong("checkedAt", System.currentTimeMillis()).apply()
                if (release != null && !activity.isFinishing && !busy()) offer(release)
            }
        }.start()
    }

    private fun fetch(): Release? {
        val base = MeetingPage.HOME.trimEnd('/') + "/app/"
        val connection = (URL(base + "version.json").openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000; readTimeout = 10_000; useCaches = false
        }
        val json = try {
            if (connection.responseCode != 200) return null
            JSONObject(connection.inputStream.bufferedReader().readText())
        } finally { connection.disconnect() }
        val code = json.optInt("versionCode", 0)
        if (code <= BuildConfig.VERSION_CODE) return null
        val file = json.optString("file")
        if (!Regex("^[A-Za-z0-9._-]+\\.apk$").matches(file)) return null
        val url = base + file
        if (!MeetingPage.isOrigin(Uri.parse(url))) return null
        val sha = json.optString("sha256").lowercase()
        if (!Regex("^[0-9a-f]{64}$").matches(sha)) return null
        return Release(code, json.optString("versionName", code.toString()), json.optString("notes"), url, sha,
            json.optLong("size", 0), BuildConfig.VERSION_CODE < json.optInt("minVersionCode", 0))
    }

    private fun offer(release: Release) {
        val skipped = prefs.getInt("skipped", 0)
        if (!release.force && skipped == release.code && System.currentTimeMillis() - prefs.getLong("skippedAt", 0) < REMIND_AGAIN_MS) return
        val message = buildString {
            append("当前 ${BuildConfig.VERSION_NAME}，新版本 ${release.name}")
            if (release.size > 0) append("（${"%.1f".format(release.size / 1024.0 / 1024.0)} MB）")
            append("。")
            if (release.notes.isNotBlank()) append("\n\n").append(release.notes)
            if (release.force) append("\n\n这次更新是必需的，更新后才能继续使用。")
        }
        dialog = MaterialAlertDialogBuilder(activity)
            .setTitle("有新版本")
            .setMessage(message)
            .setCancelable(!release.force)
            .setPositiveButton("立即更新") { _, _ -> start(release) }
            .apply {
                if (!release.force) setNegativeButton("稍后") { _, _ ->
                    prefs.edit().putInt("skipped", release.code).putLong("skippedAt", System.currentTimeMillis()).apply()
                }
            }
            .show()
    }

    private fun canInstall() = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity.packageManager.canRequestPackageInstalls()

    private fun start(release: Release) {
        if (canInstall()) return download(release)
        MaterialAlertDialogBuilder(activity)
            .setTitle("允许安装更新")
            .setMessage("第一次更新需要允许本 App「安装未知应用」。点「去设置」打开开关，再返回这里，会自动继续更新。")
            .setPositiveButton("去设置") { _, _ ->
                waitingForInstallPermission = release
                try {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
                } catch (_: Exception) {
                    activity.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun download(release: Release) {
        val progress = LinearProgressIndicator(activity).apply { isIndeterminate = true; max = 100 }
        val label = TextView(activity).apply { text = "正在下载…"; setPadding(0, 0, 0, 24) }
        val box = android.widget.LinearLayout(activity).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(64, 32, 64, 8)
            addView(label); addView(progress)
        }
        val running = MaterialAlertDialogBuilder(activity).setTitle("正在更新 ${release.name}").setView(box).setCancelable(false).show()
        Thread {
            val target = File(File(activity.cacheDir, "updates").apply { mkdirs() }, "update.apk")
            val result = try {
                fetchApk(release, target) { percent ->
                    main.post { progress.isIndeterminate = false; progress.setProgressCompat(percent, true); label.text = "正在下载 $percent%" }
                }
                null
            } catch (error: Exception) {
                Log.w(TAG, "update download failed", error)
                target.delete()
                error.message ?: "下载失败"
            }
            main.post {
                running.dismiss()
                if (result != null) {
                    MaterialAlertDialogBuilder(activity).setTitle("没能下载更新").setMessage("$result。可以稍后再试。")
                        .setPositiveButton("重试") { _, _ -> download(release) }.setNegativeButton("取消", null).show()
                } else install(target)
            }
        }.start()
    }

    private fun fetchApk(release: Release, target: File, onProgress: (Int) -> Unit) {
        val connection = (URL(release.url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000; readTimeout = 30_000; useCaches = false
        }
        try {
            if (connection.responseCode != 200) throw IllegalStateException("服务器返回 ${connection.responseCode}")
            val total = connection.contentLengthLong.takeIf { it > 0 } ?: release.size
            val digest = MessageDigest.getInstance("SHA-256")
            var done = 0L
            var shown = -1
            connection.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        digest.update(buffer, 0, n)
                        done += n
                        if (total > 0) {
                            val percent = (done * 100 / total).toInt().coerceIn(0, 100)
                            if (percent != shown) { shown = percent; onProgress(percent) }
                        }
                    }
                }
            }
            val sha = digest.digest().joinToString("") { "%02x".format(it) }
            if (sha != release.sha256) throw IllegalStateException("安装包校验不通过")
        } finally { connection.disconnect() }
    }

    private fun install(apk: File) {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try { activity.startActivity(intent) } catch (error: Exception) { Log.w(TAG, "installer not found", error) }
    }

    companion object {
        private const val TAG = "AppUpdater"
        private const val CHECK_EVERY_MS = 6 * 60 * 60 * 1000L
        private const val REMIND_AGAIN_MS = 24 * 60 * 60 * 1000L
    }
}
