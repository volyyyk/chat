import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// App-модуль Android-клиента. minSdk 24 соответствует актуальному
// React Native/AndroidX baseline; SecureStore использует AndroidKeyStore.
// Compose Compiler plugin и встроенный Kotlin согласованы с Kotlin 2.4.21.
// JNA aar обязателен для UniFFI-обвязки; сама обвязка (uniffi/
// medchat_core) и .so (jniLibs) в репозитории НЕ лежат: их кладёт сборка
// из артефактов CI (джоба android-build; локально — INTEGRATION_BINDINGS
// §3.1-3.2), поэтому git-статус дерева остаётся чистым.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "medchat.android"
    compileSdk = 37

    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "medchat.android"
        minSdk = 24
        targetSdk = 37
        versionCode = 203
        versionName = "2.2.0"
    }

    signingConfigs {
        // Подпись release-сборки задаётся переменными окружения (секреты CI,
        // в репозиторий не попадают). Без keystore release APK неподписан.
        create("release") {
            val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")
            if (!ksPath.isNullOrBlank() && file(ksPath).exists()) {
                storeFile = file(ksPath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            // Local NanoHTTPD mock only. Production/release must use HTTPS.
            manifestPlaceholders["usesCleartextTraffic"] = "true"
        }
        release {
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            // R8 + удаление неиспользуемых ресурсов. Без keystore (локальная
            // сборка/CI) APK собирается неподписанным; подпись берётся из
            // переменных окружения ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD,
            // ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            val releaseSigning = signingConfigs.getByName("release")
            if (releaseSigning.storeFile != null) {
                signingConfig = releaseSigning
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(JvmTarget.JVM_17)
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation(platform("androidx.compose:compose-bom:2026.09.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("net.java.dev.jna:jna:5.19.1@aar")
    // QR invite scanning from the native role-selection screen.
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    testImplementation("junit:junit:4.13.2")
}