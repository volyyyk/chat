package medchat.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// QR-инвайт — единственная точка входа гостя, поэтому разбор токена
// проверяется отдельно от сети: мусорный QR не должен открывать гостевой экран.
class GuestInviteTokenTest {
    private val token = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2"

    @Test
    fun acceptsRawHexTokenAndLowercasesIt() {
        assertEquals(token, parseGuestInviteToken(token))
        assertEquals(token, parseGuestInviteToken(token.uppercase()))
    }

    @Test
    fun trimsSurroundingWhitespace() {
        assertEquals(token, parseGuestInviteToken("  $token\n"))
    }

    @Test
    fun extractsTokenFromHttpsInviteLink() {
        assertEquals(
            token,
            parseGuestInviteToken("https://medchat.example/connect?token=$token")
        )
    }

    @Test
    fun extractsTokenFromHttpLinkWithExtraParameters() {
        assertEquals(
            token,
            parseGuestInviteToken("http://localhost:3000/connect?lang=ru&token=$token&utm=x")
        )
    }

    @Test
    fun rejectsLinkWithoutTokenParameter() {
        assertNull(parseGuestInviteToken("https://medchat.example/connect?lang=ru"))
    }

    @Test
    fun rejectsLinkWithMalformedToken() {
        assertNull(parseGuestInviteToken("https://medchat.example/connect?token=deadbeef"))
        assertNull(parseGuestInviteToken("https://medchat.example/connect?token=${token}00"))
        assertNull(
            parseGuestInviteToken(
                "https://medchat.example/connect?token=" + token.dropLast(1) + "z"
            )
        )
    }

    @Test
    fun rejectsRawTokenOfWrongLengthOrAlphabet() {
        assertNull(parseGuestInviteToken(token.dropLast(1)))
        assertNull(parseGuestInviteToken(token + "0"))
        assertNull(parseGuestInviteToken("g" + token.drop(1)))
        assertNull(parseGuestInviteToken(""))
        assertNull(parseGuestInviteToken("   "))
    }

    @Test
    fun rejectsNonHttpSchemesAndHostlessLinks() {
        assertNull(parseGuestInviteToken("ftp://medchat.example/connect?token=$token"))
        assertNull(parseGuestInviteToken("javascript:alert(1)?token=$token"))
        assertNull(parseGuestInviteToken("https:///connect?token=$token"))
        assertNull(parseGuestInviteToken("просто текст"))
        assertNull(parseGuestInviteToken("https://medchat.example/connect"))
    }

    @Test
    fun acceptsUppercaseTokenInsideLink() {
        assertEquals(
            token,
            parseGuestInviteToken("https://medchat.example/connect?token=${token.uppercase()}")
        )
    }
}
