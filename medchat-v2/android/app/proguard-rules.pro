# UniFFI/JNA обвязка ядра medchat_core вызывается из Kotlin через reflection.
-keep class uniffi.** { *; }
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { *; }
-dontwarn java.awt.**

# ZXing сканер QR-приглашений (JourneyApps).
-keep class com.journeyapps.barcodescanner.** { *; }
-keep class com.google.zxing.** { *; }

# Compose runtime и сериализация JSON (org.json — часть Android).
-keepattributes *Annotation*, InnerClasses, Signature, Exceptions
