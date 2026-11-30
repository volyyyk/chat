// Корень Gradle-проекта (этап 4 ч.3). Версии зафиксированы: Kotlin
// 2.0.21 — тот же, что kotlinc в джобе android-smoke; Compose-компилятор
// — плагином Kotlin (org.jetbrains.kotlin.plugin.compose, Kotlin 2.0+);
// AGP 8.13.0 собирается Gradle 9.1 (джоба CI android-build); Gradle 9.1
// нужен, потому что Android Studio поставляет JDK 21+/25, а Gradle 8.9
// отказывается стартовать на JDK новее 22.
plugins {
    id("com.android.application") version "8.13.0" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.20" apply false
}