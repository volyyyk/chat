// Корень Gradle-проекта (этап 4 ч.3). Версии зафиксированы: Kotlin 2.4.21 (совместимая stable-линия для AGP 9.3.1) и Compose Compiler plugin.
// AGP 9.3.1 использует встроенную поддержку Kotlin; kotlin-android plugin
// удалён согласно миграции AGP 9+. Gradle 9.7.1 — последний патч в диапазоне,
// полностью поддерживаемом Kotlin 2.4.21. CI выполняется на JDK 25.
plugins {
    id("com.android.application") version "9.3.1" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.4.21" apply false
}