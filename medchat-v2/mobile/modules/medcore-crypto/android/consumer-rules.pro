# UniFFI Kotlin bindings load libmedchat_core.so through JNA at runtime.
# JNA's Native class references desktop-only AWT/Swing types that do not exist
# on Android; R8 in AGP 9 treats them as missing classes and fails the release
# build with "Missing class java.awt.Component".
-dontwarn java.awt.**
-dontwarn javax.swing.**

# JNA and the generated bindings are resolved reflectively, so they must survive
# shrinking.
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { *; }
-keep class uniffi.medchat_core.** { *; }
