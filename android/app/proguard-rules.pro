# Keep Kotlin serialization, OkHttp, and WebView @JavascriptInterface bridges intact
-keepattributes *Annotation*, InnerClasses
-keepclassmembers class com.portabledevshell.android.bridge.WebControlBridge$JsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
