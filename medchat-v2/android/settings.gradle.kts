// Настройки Gradle (этап 4 ч.3 ROADMAP_NATIVE): единый app-модуль.
// Репозитории google/mavenCentral покрывают AGP/Kotlin/Compose/JNA;
// Gradle-обвязки плагинов ищутся в google + mavenCentral + portal.
pluginManagement {
    repositories {
        google()
        // Google-hosted mirror is a fallback for Maven Central artifacts when
        // repo.maven.apache.org is rate-limited or temporarily unavailable.
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}
rootProject.name = "MedchatAndroid"
include(":app")