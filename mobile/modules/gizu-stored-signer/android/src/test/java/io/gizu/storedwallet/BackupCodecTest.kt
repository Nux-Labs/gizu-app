package io.gizu.storedwallet

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BackupCodecTest {
  private fun record() =
    WalletRecord(
      "7aafcc2e-0891-4e31-a7d4-03780d7b4f12",
      StoredPasskey(byteArrayOf(1, 2, 3), ByteArray(32) { 3 }, ByteArray(32) { 4 }),
      ByteArray(32) { it.toByte() },
    )

  private val prf = ByteArray(32) { (it + 7).toByte() }

  @Test
  fun v4CannotDefaultMissingOrCoercedRecoveryCoverage() {
    val row =
      checkNotNull(javaClass.getResourceAsStream("/vault-cycle-v3.json")).bufferedReader().use {
        it.readText()
      }
    record().use { base ->
      WalletRecord(
          base.id,
          base.credential,
          base.entropy.copyOf(),
          earnChain = 8453,
          earnCycleIndex = 5,
          earnCycles = "[$row]",
          discoveryHighWater = 53,
        )
        .use { wallet ->
          val original = BackupCodec.encrypt(wallet, prf)
          for ((field, value) in
            listOf(
              "discoveryHighWater" to null,
              "discoveryHighWater" to "53",
              "discoveryHighWater" to 53.5,
              "discoveryRecoveryRequired" to null,
              "discoveryRecoveryRequired" to "false",
            )) {
            val header = JSONObject(String(original))
            val aad =
              listOf(
                  "gizu-stored-wallet",
                  "4",
                  "gizu.io",
                  "gizu-stored-evm-v1",
                  header.getString("walletId"),
                  header.getString("credentialId"),
                  header.getString("x"),
                  header.getString("y"),
                )
                .joinToString(":")
                .toByteArray()
            val key = javax.crypto.spec.SecretKeySpec(prf, "AES")
            val clear =
              CryptoEnvelope.decrypt(
                key,
                java.util.Base64.getUrlDecoder().decode(header.getString("envelope")),
                aad,
              )
            val metadata = JSONObject(String(clear))
            clear.fill(0)
            if (value == null) metadata.remove(field) else metadata.put(field, value)
            header.put(
              "envelope",
              java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(CryptoEnvelope.encrypt(key, metadata.toString().toByteArray(), aad)),
            )
            assertThrows(Exception::class.java) {
              BackupCodec.decrypt(header.toString().toByteArray(), prf)
            }
          }
          assertThrows(Exception::class.java) {
            WalletRecord(
              base.id,
              base.credential,
              base.entropy.copyOf(),
              earnChain = 1,
              earnCycleIndex = 5,
              earnCycles = "[$row]",
            )
          }
        }
    }
  }

  @Test
  fun backup_v1_v2_v3_read_v4_roundtrip() {
    val row =
      checkNotNull(javaClass.getResourceAsStream("/vault-cycle-v3.json")).bufferedReader().use {
        it.readText()
      }
    val cycles = "[$row]"
    record().use { base ->
      WalletRecord(
          base.id,
          base.credential,
          base.entropy.copyOf(),
          earnChain = 8453,
          earnCycleIndex = 5,
          earnCycles = cycles,
          discoveryHighWater = 53,
        )
        .use { wallet ->
          val bytes = BackupCodec.encrypt(wallet, prf)
          assertEquals(4, JSONObject(String(bytes)).getInt("version"))
          BackupCodec.decrypt(bytes, prf).use { restored ->
            assertEquals(cycles, restored.earnCycles)
            assertEquals(53, restored.discoveryHighWater)
          }
        }
      assertEquals(3, JSONObject(String(BackupCodec.encrypt(base, prf))).getInt("version"))
    }
  }

  @Test
  fun sharedIosFixtureUsesTheSameBackupEnvelope() {
    val bytes =
      checkNotNull(javaClass.getResourceAsStream("/android-compatible-backup.json")).use {
        it.readBytes()
      }
    BackupCodec.decrypt(bytes, ByteArray(32) { 7 }).use { record ->
      assertEquals("7aafcc2e-0891-4e31-a7d4-03780d7b4f12", record.id)
      assertArrayEquals(ByteArray(32), record.entropy)
      assertArrayEquals(byteArrayOf(1, 2, 3), record.credential.credentialId)
    }
  }

  @Test
  fun savedFileRoundTripPreservesWalletAndCredential() {
    record().use { original ->
      val file = BackupCodec.encrypt(original, prf)
      BackupCodec.decrypt(file, prf).use { restored ->
        assertEquals(original.id, restored.id)
        assertArrayEquals(original.entropy, restored.entropy)
        assertArrayEquals(original.credential.credentialId, restored.credential.credentialId)
        assertFalse(restored.verified)
      }
      assertFalse(file.contentEquals(BackupCodec.encrypt(original, prf)))
    }
  }

  @Test
  fun wrongPrfTamperedMetadataUnsupportedVersionAndTruncationFail() {
    val file = record().use { BackupCodec.encrypt(it, prf) }
    assertThrows(Exception::class.java) { BackupCodec.decrypt(file, ByteArray(32)) }
    for ((field, value) in
      listOf(
        "walletId" to "7aafcc2e-0891-4e31-a7d4-03780d7b4f13",
        "version" to 4,
        "rpId" to "other.io",
        "derivationVersion" to "other",
      )) {
      val changed = JSONObject(String(file)).put(field, value).toString().toByteArray()
      assertThrows(Exception::class.java) { BackupCodec.decrypt(changed, prf) }
    }
    assertThrows(Exception::class.java) { BackupCodec.decrypt(file.copyOf(file.size / 2), prf) }
    assertThrows(Exception::class.java) { BackupCodec.credential(ByteArray(65537)) }
  }
}
