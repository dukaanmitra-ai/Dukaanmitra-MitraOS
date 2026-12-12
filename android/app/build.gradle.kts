import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val releaseVersionCode = (System.getenv("ANDROID_VERSION_CODE")?.toIntOrNull()) ?: 1
val releaseVersionName = System.getenv("ANDROID_VERSION_NAME")?.takeIf { it.isNotBlank() } ?: "1.0.0"

android {
    namespace = "com.dukaanmitra.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.dukaanmitra.app"
        minSdk = 26
        targetSdk = 35
        versionCode = releaseVersionCode
        versionName = releaseVersionName

        buildConfigField("String", "TARGET_URL", "\"https://dukaanmitra.in/\"")
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")?.trim()
            val ksPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            val keyAliasVal = System.getenv("ANDROID_KEY_ALIAS")?.trim()
            val keyPasswordVal = System.getenv("ANDROID_KEY_PASSWORD")
            val isCi = System.getenv("CI").equals("true", ignoreCase = true)
            val requireReleaseSigningEnv =
                System.getenv("REQUIRE_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
            val allowLocalDebugSigning = findProperty("dukaanmitra.allowDebugReleaseSigning")
                ?.toString()
                ?.equals("true", ignoreCase = true) == true

            if (
                !ksPath.isNullOrEmpty() &&
                file(ksPath).isFile &&
                !ksPassword.isNullOrEmpty() &&
                !keyAliasVal.isNullOrEmpty() &&
                !keyPasswordVal.isNullOrEmpty()
            ) {
                storeFile = file(ksPath)
                storePassword = ksPassword
                keyAlias = keyAliasVal
                keyPassword = keyPasswordVal
            } else if (!isCi && !requireReleaseSigningEnv && allowLocalDebugSigning) {
                // Local-only opt-in for non-CI developer sideload builds.
                initWith(getByName("debug"))
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }
}

gradle.taskGraph.whenReady {
    val releaseSigningTasks = setOf(
        "assembleRelease",
        "bundleRelease",
        "packageRelease",
        "validateSigningRelease",
        "signReleaseBundle",
        "installRelease"
    )
    val isCi = System.getenv("CI").equals("true", ignoreCase = true)
    val requireReleaseSigningEnv =
        System.getenv("REQUIRE_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
    val allowLocalDebugSigning = findProperty("dukaanmitra.allowDebugReleaseSigning")
        ?.toString()
        ?.equals("true", ignoreCase = true) == true
    val requiresReleaseSigning = requireReleaseSigningEnv || allTasks.any { task ->
        task.project == project && task.name in releaseSigningTasks
    }

    if (requiresReleaseSigning && !(!isCi && !requireReleaseSigningEnv && allowLocalDebugSigning)) {
        val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")?.trim()
        val ksPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
        val keyAliasVal = System.getenv("ANDROID_KEY_ALIAS")?.trim()
        val keyPasswordVal = System.getenv("ANDROID_KEY_PASSWORD")

        val missing = mutableListOf<String>()
        if (ksPath.isNullOrEmpty()) {
            missing.add("ANDROID_KEYSTORE_PATH")
        } else if (!file(ksPath).isFile) {
            missing.add("ANDROID_KEYSTORE_PATH (file not found at $ksPath)")
        }
        if (ksPassword.isNullOrEmpty()) missing.add("ANDROID_KEYSTORE_PASSWORD")
        if (keyAliasVal.isNullOrEmpty()) missing.add("ANDROID_KEY_ALIAS")
        if (keyPasswordVal.isNullOrEmpty()) missing.add("ANDROID_KEY_PASSWORD")

        if (missing.isNotEmpty()) {
            throw GradleException(
                "Release builds require persistent release signing credentials. " +
                    "Missing or invalid environment variables: ${missing.joinToString(", ")}"
            )
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.12.1")
    testImplementation("junit:junit:4.13.2")
}
