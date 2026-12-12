package com.dukaanmitra.app

import java.net.URI
import java.net.URISyntaxException

enum class UrlNavigationDecision {
    ALLOW_IN_WEBVIEW,
    OPEN_EXTERNAL,
    BLOCK
}

object WebViewSecurityPolicy {
    const val ASSET_LOADER_HOST = "appassets.androidplatform.net"
    const val OFFLINE_PAGE_URL = "https://$ASSET_LOADER_HOST/assets/offline.html"

    const val RESOURCE_VIDEO_CAPTURE = "android.webkit.resource.VIDEO_CAPTURE"
    const val RESOURCE_AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    const val PERMISSION_CAMERA = "android.permission.CAMERA"
    const val PERMISSION_RECORD_AUDIO = "android.permission.RECORD_AUDIO"

    private val TRUSTED_MEDIA_HOSTS = setOf(
        "dukaanmitra.in",
        "www.dukaanmitra.in"
    )

    private val INTERNAL_HTTPS_HOSTS = TRUSTED_MEDIA_HOSTS + ASSET_LOADER_HOST

    private val ALLOWLISTED_APP_SCHEMES = setOf(
        "whatsapp",
        "upi",
        "tez",
        "phonepe",
        "paytmmp",
        "tel",
        "mailto",
        "geo"
    )

    private val SCHEME_REGEX = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*):.*")

    fun classifyNavigationUrl(url: String?): UrlNavigationDecision {
        val trimmed = url?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return UrlNavigationDecision.BLOCK
        }

        val schemeMatch = SCHEME_REGEX.matchEntire(trimmed) ?: return UrlNavigationDecision.BLOCK
        val scheme = schemeMatch.groupValues[1].lowercase()

        if (scheme == "http" || scheme == "https") {
            val authority = extractHttpAuthority(trimmed, scheme) ?: return UrlNavigationDecision.BLOCK
            if (authority.contains('\\')) {
                return UrlNavigationDecision.BLOCK
            }

            val parsedOrigin = try {
                URI("$scheme://$authority")
            } catch (_: URISyntaxException) {
                return UrlNavigationDecision.BLOCK
            }

            val host = parsedOrigin.host?.lowercase()?.takeIf { it.isNotEmpty() }
                ?: return UrlNavigationDecision.BLOCK

            val isDefaultHttpsPort = parsedOrigin.port == -1 || parsedOrigin.port == 443
            val hasNoUserInfo = parsedOrigin.rawUserInfo == null

            return if (
                scheme == "https" &&
                host in INTERNAL_HTTPS_HOSTS &&
                isDefaultHttpsPort &&
                hasNoUserInfo
            ) {
                UrlNavigationDecision.ALLOW_IN_WEBVIEW
            } else {
                UrlNavigationDecision.OPEN_EXTERNAL
            }
        }

        return if (scheme in ALLOWLISTED_APP_SCHEMES) {
            UrlNavigationDecision.OPEN_EXTERNAL
        } else {
            UrlNavigationDecision.BLOCK
        }
    }

    fun isTrustedMediaOrigin(origin: String?): Boolean {
        val trimmed = origin?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.contains('\\')) {
            return false
        }

        val uri = try {
            URI(trimmed)
        } catch (_: URISyntaxException) {
            return false
        }

        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        val isDefaultHttpsPort = uri.port == -1 || uri.port == 443
        val isOriginPath = uri.rawPath.isNullOrEmpty() || uri.rawPath == "/"

        return scheme == "https" &&
            host in TRUSTED_MEDIA_HOSTS &&
            isDefaultHttpsPort &&
            uri.rawUserInfo == null &&
            isOriginPath &&
            uri.rawQuery == null &&
            uri.rawFragment == null
    }

    fun supportedMediaResources(requestedResources: Collection<String>): List<String> {
        return requestedResources.filter {
            it == RESOURCE_VIDEO_CAPTURE || it == RESOURCE_AUDIO_CAPTURE
        }
    }

    fun requiredRuntimePermissions(
        requestedResources: Collection<String>,
        cameraGranted: Boolean,
        audioGranted: Boolean
    ): List<String> {
        val needed = mutableListOf<String>()
        if (RESOURCE_VIDEO_CAPTURE in requestedResources && !cameraGranted) {
            needed.add(PERMISSION_CAMERA)
        }
        if (RESOURCE_AUDIO_CAPTURE in requestedResources && !audioGranted) {
            needed.add(PERMISSION_RECORD_AUDIO)
        }
        return needed
    }

    fun filterGrantedResources(
        requestedResources: Collection<String>,
        cameraGranted: Boolean,
        audioGranted: Boolean
    ): List<String> {
        val granted = mutableListOf<String>()
        if (RESOURCE_VIDEO_CAPTURE in requestedResources && cameraGranted) {
            granted.add(RESOURCE_VIDEO_CAPTURE)
        }
        if (RESOURCE_AUDIO_CAPTURE in requestedResources && audioGranted) {
            granted.add(RESOURCE_AUDIO_CAPTURE)
        }
        return granted
    }

    private fun extractHttpAuthority(url: String, scheme: String): String? {
        val prefix = "$scheme://"
        if (!url.startsWith(prefix, ignoreCase = true)) {
            return null
        }
        val remainder = url.substring(prefix.length)
        val endIndex = remainder.indexOfAny(charArrayOf('/', '?', '#'))
        val authority = if (endIndex == -1) remainder else remainder.substring(0, endIndex)
        return authority.takeIf { it.isNotEmpty() }
    }
}
