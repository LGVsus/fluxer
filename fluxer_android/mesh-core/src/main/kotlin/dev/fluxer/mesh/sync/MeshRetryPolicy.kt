// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import kotlin.math.pow
import kotlin.math.roundToLong

data class MeshRetryPolicy(
	val baseDelayMs: Long = 1_000L,
	val maxDelayMs: Long = 5 * 60_000L,
	val maxAttempts: Int = 8,
	val jitterRatio: Double = 0.2,
) {
	init {
		require(baseDelayMs > 0) { "Retry base delay must be positive" }
		require(maxDelayMs >= baseDelayMs) { "Retry max delay must be at least the base delay" }
		require(maxAttempts > 0) { "Retry max attempts must be positive" }
		require(jitterRatio in 0.0..1.0) { "Retry jitter ratio must be between 0 and 1" }
	}

	fun shouldRetry(attempt: Int): Boolean = attempt in 1..maxAttempts

	fun delayMs(attempt: Int, jitterFraction: Double = 0.5): Long {
		require(shouldRetry(attempt)) { "Retry attempt $attempt is outside 1..$maxAttempts" }
		require(jitterFraction in 0.0..1.0) { "Jitter fraction must be between 0 and 1" }
		val exponent = (attempt - 1).coerceAtMost(30)
		val raw = baseDelayMs.toDouble() * 2.0.pow(exponent)
		val capped = minOf(raw, maxDelayMs.toDouble())
		val spread = capped * jitterRatio
		val low = (capped - spread).coerceAtLeast(0.0)
		val high = (capped + spread).coerceAtMost(maxDelayMs.toDouble())
		return (low + (high - low) * jitterFraction).roundToLong().coerceAtLeast(0L)
	}
}
