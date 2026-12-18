// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

private fun retryCheck(condition: Boolean, message: String) {
	if (!condition) throw AssertionError(message)
}

private fun expectRetryError(label: String, block: () -> Unit) {
	try {
		block()
	} catch (_: IllegalArgumentException) {
		return
	}
	throw AssertionError("$label: expected IllegalArgumentException")
}

fun main() {
	val policy = MeshRetryPolicy(
		baseDelayMs = 1_000L,
		maxDelayMs = 10_000L,
		maxAttempts = 5,
		jitterRatio = 0.2,
	)
	retryCheck(policy.shouldRetry(1) && policy.shouldRetry(5), "Attempts 1..5 must be retryable")
	retryCheck(!policy.shouldRetry(0) && !policy.shouldRetry(6), "Attempts outside 1..5 must be exhausted")
	retryCheck(policy.delayMs(1, 0.5) == 1_000L, "First retry must use the base delay")
	retryCheck(policy.delayMs(2, 0.5) == 2_000L, "Second retry must double the base delay")
	retryCheck(policy.delayMs(3, 0.5) == 4_000L, "Third retry must use 4x the base delay")
	retryCheck(policy.delayMs(4, 0.5) == 8_000L, "Fourth retry must use 8x the base delay")
	retryCheck(policy.delayMs(1, 0.0) == 800L, "Low jitter must subtract the jitter ratio")
	retryCheck(policy.delayMs(1, 1.0) == 1_200L, "High jitter must add the jitter ratio")
	retryCheck(policy.delayMs(5, 0.5) == 9_000L, "Delay must cap before applying jitter")
	retryCheck(policy.delayMs(5, 0.0) == 8_000L, "Capped low jitter must stay above zero")
	retryCheck(policy.delayMs(5, 1.0) == 10_000L, "Capped high jitter must not exceed the max")

	val fixed = MeshRetryPolicy(baseDelayMs = 2_000L, maxDelayMs = 2_000L, jitterRatio = 0.0)
	retryCheck(fixed.delayMs(1, 0.0) == 2_000L, "Zero jitter low bound")
	retryCheck(fixed.delayMs(3, 1.0) == 2_000L, "Zero jitter high bound")
	retryCheck(fixed.delayMs(8, 0.5) == 2_000L, "Fixed policy must stay capped")

	expectRetryError("Attempt zero") { policy.delayMs(0) }
	expectRetryError("Attempt beyond max") { policy.delayMs(6) }
	expectRetryError("Negative jitter") { policy.delayMs(1, -0.1) }
	expectRetryError("Jitter above one") { policy.delayMs(1, 1.1) }
	expectRetryError("Invalid base") { MeshRetryPolicy(baseDelayMs = 0L) }
	expectRetryError("Max below base") { MeshRetryPolicy(baseDelayMs = 2_000L, maxDelayMs = 1_000L) }
	expectRetryError("Invalid attempts") { MeshRetryPolicy(maxAttempts = 0) }
	expectRetryError("Invalid jitter ratio") { MeshRetryPolicy(jitterRatio = 1.1) }

	println("mesh retry policy: all checks passed")
}
