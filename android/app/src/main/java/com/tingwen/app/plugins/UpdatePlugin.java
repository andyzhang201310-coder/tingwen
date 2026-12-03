package com.tingwen.app.plugins;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * 应用内更新插件：查最新发行版 → 下 APK → 拉起系统安装器。
 *
 * 为什么不用网页 fetch：WebView 走的是 https://localhost 源，请求 GitHub API 会被
 * CORS 和证书链双重限制；安卓上的网络策略也不完全等同浏览器。原生走 OkHttp 最稳，
 * 还能把下载进度通过事件回传给前端画进度条。
 *
 * 安装环节依赖两样东西：
 * 1) AndroidManifest 里的 REQUEST_INSTALL_PACKAGES 权限；
 * 2) FileProvider（applicationId + ".fileprovider"，file_paths.xml 已把 cache 目录暴露）。
 *    没这个权限时不能硬装，只能把用户导到「安装未知应用」的系统开关页，再让他重试。
 */
@CapacitorPlugin(name = "Update")
public class UpdatePlugin extends Plugin {
    private static final String TAG = "Update";
    /** GitHub 要求带 UA，否则 403 */
    private static final String UA = "TingWen-Android";
    private static final long MAX_APK_BYTES = 200L * 1024 * 1024;

    private OkHttpClient client() {
        return new OkHttpClient.Builder()
                .connectTimeout(8, TimeUnit.SECONDS)
                .readTimeout(15, TimeUnit.SECONDS)
                .build();
    }

    /** 查最新发行版；返回 tag / 说明 / APK 地址与体积，交给前端比版本号 */
    @PluginMethod
    public void latest(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("缺少 url", "BAD_ARGS");
            return;
        }
        try (Response resp = client().newCall(new Request.Builder()
                .url(url)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", UA)
                .build()).execute()) {
            if (!resp.isSuccessful()) {
                call.reject("HTTP " + resp.code(), "HTTP_" + resp.code());
                return;
            }
            ResponseBody body = resp.body();
            if (body == null) {
                call.reject("响应为空", "EMPTY");
                return;
            }
            JSONObject json = new JSONObject(body.string());
            JSObject ret = new JSObject();
            ret.put("tag", json.optString("tag_name", ""));
            ret.put("name", json.optString("name", ""));
            ret.put("notes", json.optString("body", ""));
            ret.put("publishedAt", json.optString("published_at", ""));
            ret.put("pageUrl", json.optString("html_url", ""));

            /* 附件里挑第一个 .apk；没有就返回空串，前端会把按钮降级成「打开发行页」 */
            String apkUrl = "";
            long apkSize = 0;
            JSONArray assets = json.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject a = assets.optJSONObject(i);
                    if (a == null) continue;
                    String name = a.optString("name", "");
                    if (name.toLowerCase().endsWith(".apk")) {
                        apkUrl = a.optString("browser_download_url", "");
                        apkSize = a.optLong("size", 0);
                        ret.put("apkName", name);
                        break;
                    }
                }
            }
            ret.put("apkUrl", apkUrl);
            ret.put("apkSize", apkSize);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "latest failed", e);
            call.reject("检查更新失败：" + e.getMessage(), "NETWORK");
        }
    }

    /** 下载 APK 到 cache/update/，期间用 progress 事件回传字节数 */
    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String name = safeName(call.getString("name", "tingwen-update.apk"));
        if (url == null || url.isEmpty()) {
            call.reject("缺少 url", "BAD_ARGS");
            return;
        }
        File dir = new File(getContext().getCacheDir(), "update");
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("无法创建下载目录", "IO");
            return;
        }
        /* 先清掉上一次的残留，避免磁盘上叠一堆旧包 */
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) {
            if (f.isFile()) f.delete();
        }
        File dst = new File(dir, name);
        try (Response resp = client().newCall(new Request.Builder()
                .url(url)
                .header("User-Agent", UA)
                .build()).execute()) {
            if (!resp.isSuccessful()) {
                call.reject("HTTP " + resp.code(), "HTTP_" + resp.code());
                return;
            }
            ResponseBody body = resp.body();
            if (body == null) {
                call.reject("响应为空", "EMPTY");
                return;
            }
            long total = body.contentLength();
            if (total > MAX_APK_BYTES) {
                call.reject("安装包体积异常", "TOO_LARGE");
                return;
            }
            long received = 0;
            long lastEmit = 0;
            byte[] buf = new byte[128 * 1024];
            try (InputStream in = body.byteStream(); FileOutputStream out = new FileOutputStream(dst)) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    received += n;
                    if (received > MAX_APK_BYTES) throw new Exception("安装包体积异常");
                    /* 每 200ms 推一次进度，太密会把桥接刷爆 */
                    long now = System.currentTimeMillis();
                    if (now - lastEmit > 200) {
                        lastEmit = now;
                        JSObject p = new JSObject();
                        p.put("received", received);
                        p.put("total", total > 0 ? total : 0);
                        notifyListeners("progress", p);
                    }
                }
                out.flush();
            }
            if (dst.length() <= 0) {
                dst.delete();
                call.reject("下载结果为空", "EMPTY");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("path", dst.getAbsolutePath());
            ret.put("size", dst.length());
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "download failed", e);
            dst.delete();
            call.reject("下载失败：" + e.getMessage(), "NETWORK");
        }
    }

    /** 拉起系统安装器；没有「安装未知应用」权限时先跳到开关页 */
    @PluginMethod
    public void install(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.reject("缺少安装包路径", "BAD_ARGS");
            return;
        }
        File apk = new File(path);
        if (!apk.exists() || apk.length() <= 0) {
            call.reject("安装包不存在，请重新下载", "MISSING");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !getContext().getPackageManager().canRequestPackageInstalls()) {
                Intent setting = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName()));
                setting.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(setting);
                call.reject("需要先允许安装未知来源应用", "NEED_PERMISSION");
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(),
                    getContext().getPackageName() + ".fileprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            Log.e(TAG, "install failed", e);
            call.reject("无法打开安装器：" + e.getMessage(), "INSTALL");
        }
    }

    /** 文件名只留最后一段，防止写到 update 目录之外 */
    private String safeName(String raw) {
        String name = raw == null ? "tingwen-update.apk" : raw.trim();
        int cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (cut >= 0) name = name.substring(cut + 1);
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (name.isEmpty()) name = "tingwen-update.apk";
        if (!name.toLowerCase().endsWith(".apk")) name += ".apk";
        return name.length() > 120 ? name.substring(0, 116) + ".apk" : name;
    }
}
