import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// App-модуль тестового сервера. Минимум зависимостей: Compose для экрана
// управления и NanoHTTPD (один маленький jar) как встроенный HTTP-сервер.
// Никакого Rust-ядра и БД: это эмуляция API для смоук-тестов клиентов.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "medchat.servermock"
    compileSdk = 37

    defaultConfig {
        applicationId = "medchat.servermock"
        minSdk = 24
        targetSdk = 37
        versionCode = 101
        versionName = "1.1.0"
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
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation(platform("androidx.compose:compose-bom:2026.09.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("org.nanohttpd:nanohttpd:2.3.1")
    testImplementation("junit:junit:4.13.2")
    // В JVM-unit-тестах android.jar отдаёт заглушки org.json, которые бросают
    // "Stub!" при вызове. MockServer собирает ответы через org.json, поэтому
    // тестам нужна рабочая реализация на test-classpath.
    testImplementation("org.json:json:20260814")
}
