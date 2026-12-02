package io.gizu.storedwallet

import java.security.MessageDigest
import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WalletCatalogueCompatibilityTest {
  @Test
  fun readsSwiftAndAndroidSnapshots() {
    WalletRecoveryCrypto(ByteArray(32) { it.toByte() }).use { crypto ->
      for (platform in listOf("ios", "android")) {
        val fixture =
          checkNotNull(javaClass.getResourceAsStream("/$platform-wallet-catalogue.json")).use {
            JSONObject(it.bufferedReader().readText())
          }
        assertEquals(crypto.locator, fixture.getString("locator"))
        assertEquals(crypto.token, fixture.getString("token"))
        val root = fixture.getJSONObject("root")
        val manifest =
          JSONObject(
            String(
              crypto.decrypt(crypto.locator, root.getLong("revision"), root.getString("ciphertext"))
            )
          )
        val pageId = manifest.getJSONArray("pages").getString(0)
        assertEquals(fixture.getString("pageID"), pageId)
        val page = fixture.getJSONObject("page")
        val clear = crypto.decrypt(pageId, 1, page.getString("ciphertext"))
        assertArrayEquals(Base64.getDecoder().decode(fixture.getString("clear")), clear)
        assertEquals(clear.size, manifest.getInt("size"))
        val digest = MessageDigest.getInstance("SHA-256").digest(clear)
        assertEquals(digest.joinToString("") { "%02x".format(it) }, manifest.getString("digest"))
      }
    }
  }
}
