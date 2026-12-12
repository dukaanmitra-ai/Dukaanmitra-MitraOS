package com.dukaanmitra.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewSecurityPolicyTest {

    @Test
    fun classifyNavigationUrl_allowsInternalHttpsHosts() {
        assertEquals(
            UrlNavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewSecurityPolicy.classifyNavigationUrl("https://dukaanmitra.in/")
        )
        assertEquals(
            UrlNavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewSecurityPolicy.classifyNavigationUrl("https://dukaanmitra.in/dashboard?tab=billing")
        )
        assertEquals(
            UrlNavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewSecurityPolicy.classifyNavigationUrl("https://www.dukaanmitra.in/login")
        )
        assertEquals(
            UrlNavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewSecurityPolicy.classifyNavigationUrl("HTTPS://WWW.DUKAANMITRA.IN/orders")
        )
        assertEquals(
            UrlNavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewSecurityPolicy.classifyNavigationUrl(WebViewSecurityPolicy.OFFLINE_PAGE_URL)
        )
    }

    @Test
    fun classifyNavigationUrl_opensExternalForNonInternalHttpAndHttps() {
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("https://evil.example.com/phish")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("https://wa.me/919999999999?text=Hello World")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("http://dukaanmitra.in/")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("http://www.dukaanmitra.in/login")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("https://dukaanmitra.in.evil.com/")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("https://dukaanmitra.in@evil.com/")
        )
        assertEquals(
            UrlNavigationDecision.OPEN_EXTERNAL,
            WebViewSecurityPolicy.classifyNavigationUrl("https://dukaanmitra.in:8443/")
        )
    }

    @Test
    fun classifyNavigationUrl_opensExternalForAllowlistedAppSchemes() {
        val allowlistedUrls = listOf(
            "whatsapp://send?phone=919999999999&text=Hello World",
            "upi://pay?pa=shop@upi&pn=My Shop&am=100",
            "tez://upi/pay?pa=shop@upi",
            "phonepe://pay?pa=shop@upi",
            "paytmmp://pay?pa=shop@upi",
            "tel:+919999999999",
            "mailto:support@dukaanmitra.in",
            "geo:12.9716,77.5946?q=DukaanMitra"
        )
        for (url in allowlistedUrls) {
            assertEquals(
                "Expected OPEN_EXTERNAL for $url",
                UrlNavigationDecision.OPEN_EXTERNAL,
                WebViewSecurityPolicy.classifyNavigationUrl(url)
            )
        }
    }

    @Test
    fun classifyNavigationUrl_blocksFileAndUnknownSchemes() {
        val blockedUrls = listOf(
            null,
            "",
            "   ",
            "file:///android_asset/offline.html",
            "file:///etc/hosts",
            "FILE:///sdcard/Download/payload.html",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "content://com.dukaanmitra.app.provider/secret",
            "intent://scan/#Intent;scheme=zxing;end",
            "about:blank",
            "customscheme://open",
            "https://dukaanmitra.in\\@evil.com/"
        )
        for (url in blockedUrls) {
            assertEquals(
                "Expected BLOCK for $url",
                UrlNavigationDecision.BLOCK,
                WebViewSecurityPolicy.classifyNavigationUrl(url)
            )
        }
    }

    @Test
    fun isTrustedMediaOrigin_acceptsOnlyHttpsDukaanmitraOrigins() {
        assertTrue(WebViewSecurityPolicy.isTrustedMediaOrigin("https://dukaanmitra.in"))
        assertTrue(WebViewSecurityPolicy.isTrustedMediaOrigin("https://dukaanmitra.in/"))
        assertTrue(WebViewSecurityPolicy.isTrustedMediaOrigin("https://www.dukaanmitra.in"))
        assertTrue(WebViewSecurityPolicy.isTrustedMediaOrigin("https://www.dukaanmitra.in/"))
        assertTrue(WebViewSecurityPolicy.isTrustedMediaOrigin("HTTPS://DUKAANMITRA.IN/"))

        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin(null))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin(""))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("http://dukaanmitra.in/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://evil.com/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://dukaanmitra.in.evil.com/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://sub.dukaanmitra.in/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://appassets.androidplatform.net/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://dukaanmitra.in:8443/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("https://user@dukaanmitra.in/"))
        assertFalse(WebViewSecurityPolicy.isTrustedMediaOrigin("file:///android_asset/offline.html"))
    }

    @Test
    fun filterGrantedResources_handlesPartialAndUnsupportedPermissionGrants() {
        val bothRequested = listOf(
            WebViewSecurityPolicy.RESOURCE_VIDEO_CAPTURE,
            WebViewSecurityPolicy.RESOURCE_AUDIO_CAPTURE
        )

        assertEquals(
            listOf(WebViewSecurityPolicy.RESOURCE_VIDEO_CAPTURE),
            WebViewSecurityPolicy.filterGrantedResources(
                requestedResources = bothRequested,
                cameraGranted = true,
                audioGranted = false
            )
        )

        assertEquals(
            listOf(WebViewSecurityPolicy.RESOURCE_AUDIO_CAPTURE),
            WebViewSecurityPolicy.filterGrantedResources(
                requestedResources = bothRequested,
                cameraGranted = false,
                audioGranted = true
            )
        )

        assertEquals(
            bothRequested,
            WebViewSecurityPolicy.filterGrantedResources(
                requestedResources = bothRequested,
                cameraGranted = true,
                audioGranted = true
            )
        )

        assertEquals(
            emptyList<String>(),
            WebViewSecurityPolicy.filterGrantedResources(
                requestedResources = bothRequested,
                cameraGranted = false,
                audioGranted = false
            )
        )

        assertEquals(
            listOf(WebViewSecurityPolicy.RESOURCE_VIDEO_CAPTURE),
            WebViewSecurityPolicy.filterGrantedResources(
                requestedResources = listOf(
                    WebViewSecurityPolicy.RESOURCE_VIDEO_CAPTURE,
                    "android.webkit.resource.PROTECTED_MEDIA_ID"
                ),
                cameraGranted = true,
                audioGranted = true
            )
        )
    }

    @Test
    fun requiredRuntimePermissions_requestsOnlyMissingPermissions() {
        val bothRequested = listOf(
            WebViewSecurityPolicy.RESOURCE_VIDEO_CAPTURE,
            WebViewSecurityPolicy.RESOURCE_AUDIO_CAPTURE
        )

        assertEquals(
            listOf(WebViewSecurityPolicy.PERMISSION_RECORD_AUDIO),
            WebViewSecurityPolicy.requiredRuntimePermissions(
                requestedResources = bothRequested,
                cameraGranted = true,
                audioGranted = false
            )
        )

        assertEquals(
            listOf(WebViewSecurityPolicy.PERMISSION_CAMERA),
            WebViewSecurityPolicy.requiredRuntimePermissions(
                requestedResources = bothRequested,
                cameraGranted = false,
                audioGranted = true
            )
        )

        assertEquals(
            emptyList<String>(),
            WebViewSecurityPolicy.requiredRuntimePermissions(
                requestedResources = bothRequested,
                cameraGranted = true,
                audioGranted = true
            )
        )
    }
}
