package medchat.android

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

class ApiServiceUrlTest {
    @Test
    fun normalizesHttpsAndRemovesTrailingSlash() {
        assertEquals(
            "https://chat.example:8443",
            ApiService.normalize("  https://chat.example:8443/  ")
        )
    }

    @Test
    fun acceptsLocalDebugHttpEndpoint() {
        assertEquals(
            "http://10.0.2.2:3000",
            ApiService.normalize("http://10.0.2.2:3000")
        )
    }

    @Test
    fun rejectsUnsupportedSchemesAndMissingHosts() {
        listOf("ftp://chat.example", "file:///tmp/chat", "https:///missing-host").forEach { value ->
            assertRejected(value)
        }
    }

    @Test
    fun rejectsCredentialsQueriesFragmentsAndBasePaths() {
        listOf(
            "https://user:pass@chat.example",
            "https://chat.example?token=secret",
            "https://chat.example/#fragment",
            "https://chat.example/api"
        ).forEach { value ->
            assertRejected(value)
        }
    }

    @Test
    fun rejectsInvalidPorts() {
        assertRejected("https://chat.example:0")
        assertRejected("https://chat.example:65536")
    }

    private fun assertRejected(value: String) {
        try {
            ApiService.normalize(value)
            fail("Expected invalid server URL to be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }
}
