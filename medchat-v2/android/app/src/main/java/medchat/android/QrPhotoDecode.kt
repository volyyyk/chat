package medchat.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * Разбор QR-кода из картинки, выбранной в галерее. Нужен, когда камеры нет:
 * врач скачивает QR-файл, отправляет пациенту, тот открывает фото в приложении.
 * Повороты 0/90/180/270 и TRY_HARDER — скриншоты и пересланные фото
 * часто повёрнуты и уменьшены мессенджером.
 */
object QrPhotoDecode {
    private const val MAX_SIDE = 1600

    fun decode(context: Context, uri: Uri): String? {
        val bitmap = context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it)
        } ?: return null
        return decodeBitmap(scaleDown(bitmap))
    }

    private fun scaleDown(bitmap: Bitmap): Bitmap {
        val longest = maxOf(bitmap.width, bitmap.height)
        if (longest <= MAX_SIDE) return bitmap
        val ratio = MAX_SIDE.toFloat() / longest
        return Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * ratio).toInt().coerceAtLeast(1),
            (bitmap.height * ratio).toInt().coerceAtLeast(1),
            true)
    }

    private fun decodeBitmap(bitmap: Bitmap): String? {
        val hints = mapOf(
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE))

        for (degrees in intArrayOf(0, 90, 180, 270)) {
            val candidate = if (degrees == 0) bitmap else rotate(bitmap, degrees)
            val width = candidate.width
            val height = candidate.height
            if (width <= 0 || height <= 0) continue

            val pixels = IntArray(width * height)
            candidate.getPixels(pixels, 0, width, 0, 0, width, height)
            val source = RGBLuminanceSource(width, height, pixels)

            val text = runCatching {
                MultiFormatReader().apply { setHints(hints) }
                    .decode(BinaryBitmap(HybridBinarizer(source)))
                    .text
            }.getOrNull()

            if (!text.isNullOrBlank()) return text
        }
        return null
    }

    private fun rotate(bitmap: Bitmap, degrees: Int): Bitmap {
        val matrix = Matrix().apply { postRotate(degrees.toFloat()) }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }
}
