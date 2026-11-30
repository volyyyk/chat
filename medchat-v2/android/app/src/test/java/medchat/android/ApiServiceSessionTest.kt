package medchat.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ApiServiceSessionTest {
    @Test
    fun setSessionPublishesAccessAndRefreshTokensTogether() {
        val service = ApiService.connect("https://chat.example")
        service.setSession("access-a", "refresh-a")

        assertEquals("access-a", service.token)
        assertEquals("refresh-a", service.refreshToken)
    }

    @Test
    fun clearSessionInvalidatesBothCredentials() {
        val service = ApiService.connect("https://chat.example")
        service.setSession("access-a", "refresh-a")

        service.clearSession()

        assertNull(service.token)
        assertNull(service.refreshToken)
    }

    @Test
    fun replacingSessionDoesNotRetainPreviousRefreshToken() {
        val service = ApiService.connect("https://chat.example")
        service.setSession("access-a", "refresh-a")
        service.setSession("access-b", null)

        assertEquals("access-b", service.token)
        assertNull(service.refreshToken)
    }
}
