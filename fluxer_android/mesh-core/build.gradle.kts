// SPDX-License-Identifier: AGPL-3.0-or-later

plugins {
	kotlin("jvm")
}

kotlin {
	jvmToolchain(21)
}

dependencies {
	testImplementation(kotlin("test"))
}

tasks.test {
	failOnNoDiscoveredTests = false
}

val parityTest by tasks.registering(JavaExec::class) {
	group = "verification"
	description = "Runs the TypeScript/Kotlin mesh protocol parity fixture."
	classpath = sourceSets.test.get().runtimeClasspath
	mainClass.set("dev.fluxer.mesh.MeshCoreParityTestKt")
	systemProperty(
		"mesh.parity.fixture",
		layout.projectDirectory.file("src/test/resources/mesh-parity-vector.json").asFile.absolutePath,
	)
}

val syncTest by tasks.registering(JavaExec::class) {
	group = "verification"
	description = "Runs the in-memory mesh relay and offline sync engine checks."
	classpath = sourceSets.test.get().runtimeClasspath
	mainClass.set("dev.fluxer.mesh.sync.MeshSyncEngineTestKt")
}

val groupTest by tasks.registering(JavaExec::class) {
	group = "verification"
	description = "Runs group invitation, membership, and key rotation sync checks."
	classpath = sourceSets.test.get().runtimeClasspath
	mainClass.set("dev.fluxer.mesh.sync.MeshGroupSyncTestKt")
}

val retryTest by tasks.registering(JavaExec::class) {
	group = "verification"
	description = "Runs deterministic retry backoff and jitter checks."
	classpath = sourceSets.test.get().runtimeClasspath
	mainClass.set("dev.fluxer.mesh.sync.MeshRetryPolicyTestKt")
}

tasks.named("check") {
	dependsOn(parityTest, syncTest, groupTest, retryTest)
}
