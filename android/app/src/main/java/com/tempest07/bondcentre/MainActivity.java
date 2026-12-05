package com.tempest07.bondcentre;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Locale;

public class MainActivity extends Activity {
    public static final String BASE_URL = "https://tempest07.com/bond-centre/";

    private static final int FILE_CHOOSER_REQUEST = 7401;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 7402;

    private WebView webView;
    private ValueCallback<Uri[]> fileChooserCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ReminderReceiver.ensureChannel(this);
        requestNotificationPermissionIfNeeded();
        ReminderSyncWorker.schedulePeriodicSync(this);
        ReminderSyncWorker.requestOneShotSync(this);
        webView = new WebView(this);
        webView.setBackgroundColor(Color.rgb(244, 246, 251));
        setContentView(webView);
        configureWebView();
        loadFromIntent(getIntent(), BASE_URL + "#reminders");
        scheduleStatusBarHide();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        loadFromIntent(intent, BASE_URL + "#reminders");
    }

    private void scheduleStatusBarHide() {
        if (webView == null) return;
        webView.post(this::hideStatusBarSafely);
    }

    private void hideStatusBarSafely() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController controller = webView.getWindowInsetsController();
                if (controller == null) return;
                controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                controller.hide(WindowInsets.Type.statusBars());
                return;
            }
            webView.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            );
        } catch (RuntimeException ignored) {
            // The fullscreen theme remains active if an OEM insets controller is not ready.
        }
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " Tempest07Android/" + BuildConfig.VERSION_NAME);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookieManager.setAcceptThirdPartyCookies(webView, false);
        }

        webView.addJavascriptInterface(new AndroidBridge(), "Tempest07Android");
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            handleDownload(url, userAgent, contentDisposition, mimeType);
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(Uri.parse(url));
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, WebChromeClient.FileChooserParams fileChooserParams) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = filePathCallback;
                try {
                    Intent chooserIntent = fileChooserParams.createIntent();
                    if (fileChooserParams.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                        chooserIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    startActivityForResult(chooserIntent, FILE_CHOOSER_REQUEST);
                } catch (ActivityNotFoundException error) {
                    fileChooserCallback = null;
                    return false;
                }
                return true;
            }
        });
    }

    private boolean handleUrl(Uri uri) {
        if (uri == null) return true;
        String scheme = String.valueOf(uri.getScheme()).toLowerCase(Locale.ROOT);
        if ("about:blank".equals(uri.toString())) return false;
        if ("https".equals(scheme) && isInternalHost(uri)) return false;
        if (!isAllowedExternalScheme(scheme)) return true;
        Intent external = new Intent(Intent.ACTION_VIEW, uri);
        try {
            startActivity(external);
            return true;
        } catch (ActivityNotFoundException error) {
            return true;
        }
    }

    private boolean isAllowedExternalScheme(String scheme) {
        return "https".equals(scheme)
            || "http".equals(scheme)
            || "mailto".equals(scheme)
            || "tel".equals(scheme)
            || "sms".equals(scheme);
    }

    private boolean isInternalHost(Uri uri) {
        if (uri == null || uri.getUserInfo() != null) return false;
        String host = String.valueOf(uri.getHost()).toLowerCase(Locale.ROOT);
        return host.equals("tempest07.com")
            || host.equals("www.tempest07.com")
            || host.equals("credit-bond-process.pages.dev");
    }

    private void loadFromIntent(Intent intent, String fallbackUrl) {
        String url = intent == null ? "" : intent.getStringExtra("url");
        Uri data = intent == null ? null : intent.getData();
        if ((url == null || url.isEmpty()) && data != null) url = data.toString();
        webView.loadUrl(safeInternalUrl(url, fallbackUrl));
    }

    private String safeInternalUrl(String candidate, String fallbackUrl) {
        if (candidate == null) return fallbackUrl;
        String trimmed = candidate.trim();
        if (trimmed.isEmpty() || trimmed.indexOf('\\') >= 0) return fallbackUrl;
        for (int index = 0; index < trimmed.length(); index += 1) {
            char ch = trimmed.charAt(index);
            if (ch < 0x20 || ch == 0x7f) return fallbackUrl;
        }
        Uri uri = Uri.parse(trimmed);
        String scheme = String.valueOf(uri.getScheme()).toLowerCase(Locale.ROOT);
        return "https".equals(scheme) && isInternalHost(uri) ? uri.toString() : fallbackUrl;
    }

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        if (url == null || url.startsWith("blob:") || url.startsWith("data:")) return;
        Uri uri = Uri.parse(url);
        String scheme = String.valueOf(uri.getScheme()).toLowerCase(Locale.ROOT);
        if (!"https".equals(scheme) || !isInternalHost(uri)) return;
        try {
            DownloadManager.Request request = new DownloadManager.Request(uri);
            String filename = sanitizeExportFilename(URLUtil.guessFileName(url, contentDisposition, mimeType));
            request.setMimeType(mimeType);
            request.setTitle(filename);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) request.addRequestHeader("Cookie", cookie);
            if (userAgent != null && !userAgent.isEmpty()) request.addRequestHeader("User-Agent", userAgent);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
            DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (manager != null) {
                manager.enqueue(request);
                Toast.makeText(this, "已开始下载：" + filename, Toast.LENGTH_SHORT).show();
            }
        } catch (RuntimeException ignored) {
            Toast.makeText(this, "下载失败，请稍后重试", Toast.LENGTH_SHORT).show();
        }
    }

    private String sanitizeExportFilename(String rawName) {
        String cleaned = String.valueOf(rawName == null ? "" : rawName)
            .replaceAll("[\\\\/:*?\"<>|\\r\\n\\u0000-\\u001f]", "_")
            .trim();
        if (cleaned.isEmpty() || cleaned.equals(".") || cleaned.equals("..")) {
            return "bond-centre-export.bin";
        }
        return cleaned.length() > 140 ? cleaned.substring(0, 140) : cleaned;
    }

    private boolean saveExportBytes(String rawFilename, String mimeType, String base64Data) {
        if (base64Data == null || base64Data.isEmpty() || base64Data.length() > 28 * 1024 * 1024) {
            return false;
        }
        String filename = sanitizeExportFilename(rawFilename);
        String safeMime = (mimeType == null || mimeType.trim().isEmpty()) ? "application/octet-stream" : mimeType.trim();
        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) return false;
                try (OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) return false;
                    out.write(bytes);
                }
            } else {
                File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) return false;
                File target = new File(dir, filename);
                try (FileOutputStream out = new FileOutputStream(target)) {
                    out.write(bytes);
                }
            }
            runOnUiThread(() -> Toast.makeText(this, "已保存到下载：" + filename, Toast.LENGTH_SHORT).show());
            return true;
        } catch (Exception ignored) {
            runOnUiThread(() -> Toast.makeText(this, "导出保存失败", Toast.LENGTH_SHORT).show());
            return false;
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        try {
            CookieManager.getInstance().flush();
        } catch (RuntimeException ignored) {
        }
    }

    @Override
    protected void onDestroy() {
        if (fileChooserCallback != null) {
            fileChooserCallback.onReceiveValue(null);
            fileChooserCallback = null;
        }
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST
            && grantResults.length > 0
            && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            ReminderSyncWorker.requestOneShotSync(this);
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != FILE_CHOOSER_REQUEST || fileChooserCallback == null) return;
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                results = new Uri[count];
                for (int index = 0; index < count; index += 1) {
                    results[index] = data.getClipData().getItemAt(index).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[] { data.getData() };
            }
        }
        fileChooserCallback.onReceiveValue(results);
        fileChooserCallback = null;
    }

    private void handleReminderSync(String payload) {
        ReminderSync.handleReminderPayload(this, payload);
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATION_PERMISSION_REQUEST);
    }

    public class AndroidBridge {
        @JavascriptInterface
        public void syncReminders(String json) {
            runOnUiThread(() -> handleReminderSync(json));
        }

        @JavascriptInterface
        public boolean saveExport(String filename, String mimeType, String base64Data) {
            return saveExportBytes(filename, mimeType, base64Data);
        }
    }
}
