package io.github.cirkuitnet.openvend

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        createChannels()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "openvend/notifications")
            .setMethodCallHandler { call, result ->
                if (call.method == "openSettings") {
                    openSettings()
                    result.success(null)
                } else {
                    result.notImplemented()
                }
            }
    }

    /** The server names these ids in what it sends. People can silence each in the phone's settings. */
    private fun createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val high = NotificationManager.IMPORTANCE_HIGH
        getSystemService(NotificationManager::class.java).createNotificationChannels(
            listOf(
                NotificationChannel("sales", "Sales", high),
                NotificationChannel("problems", "Needs attention", high),
            )
        )
    }

    private fun openSettings() {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:$packageName"))
        }
        startActivity(intent)
    }
}
