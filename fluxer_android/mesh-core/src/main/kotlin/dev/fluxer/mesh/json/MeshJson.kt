// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.json

sealed interface JsonValue {
	data object Null : JsonValue
	data class Bool(val value: Boolean) : JsonValue
	data class Num(val value: Long) : JsonValue
	data class Decimal(val value: Double) : JsonValue
	data class Str(val value: String) : JsonValue
	data class Arr(val values: List<JsonValue>) : JsonValue
	data class Obj(val values: Map<String, JsonValue>) : JsonValue
}

class JsonParseException(message: String) : Exception(message)

object MeshJson {
	fun parse(text: String): JsonValue = Parser(text).parse()

	fun canonical(value: JsonValue): String =
		when (value) {
			JsonValue.Null -> "null"
			is JsonValue.Bool -> if (value.value) "true" else "false"
			is JsonValue.Num -> value.value.toString()
			is JsonValue.Decimal -> formatDecimal(value.value)
			is JsonValue.Str -> quote(value.value)
			is JsonValue.Arr -> value.values.joinToString(prefix = "[", postfix = "]", separator = ",") { canonical(it) }
			is JsonValue.Obj -> {
				val keys = value.values.keys.sorted()
				keys.joinToString(prefix = "{", postfix = "}", separator = ",") { key ->
					"${quote(key)}:${canonical(value.values.getValue(key))}"
				}
			}
		}

	fun stringify(value: JsonValue): String = canonical(value)

	fun quote(value: String): String = buildString {
		append('"')
		for (char in value) {
			when (char) {
				'"' -> append("\\\"")
				'\\' -> append("\\\\")
				'\b' -> append("\\b")
				'\u000C' -> append("\\f")
				'\n' -> append("\\n")
				'\r' -> append("\\r")
				'\t' -> append("\\t")
				else -> {
					if (char.code < 0x20) {
						append("\\u")
						append(char.code.toString(16).padStart(4, '0'))
					} else {
						append(char)
					}
				}
			}
		}
		append('"')
	}

	fun obj(vararg entries: Pair<String, JsonValue>): JsonValue.Obj = JsonValue.Obj(linkedMapOf(*entries))
	fun arr(vararg values: JsonValue): JsonValue.Arr = JsonValue.Arr(values.toList())
	fun str(value: String): JsonValue.Str = JsonValue.Str(value)
	fun num(value: Long): JsonValue.Num = JsonValue.Num(value)
	fun bool(value: Boolean): JsonValue.Bool = JsonValue.Bool(value)

	private fun formatDecimal(value: Double): String {
		if (!value.isFinite()) throw JsonParseException("Non-finite number")
		if (value == 0.0) return "0"
		if (value % 1.0 == 0.0 && kotlin.math.abs(value) < 9.0e15) {
			return value.toLong().toString()
		}
		return value.toString().replace("E", "e")
	}

	private class Parser(private val source: String) {
		private var index = 0

		fun parse(): JsonValue {
			skipWhitespace()
			val value = parseValue()
			skipWhitespace()
			if (index != source.length) fail("Unexpected trailing characters")
			return value
		}

		private fun parseValue(): JsonValue {
			if (index >= source.length) fail("Unexpected end of JSON")
			return when (val char = source[index]) {
				'{' -> parseObject()
				'[' -> parseArray()
				'"' -> JsonValue.Str(parseString())
				't' -> parseLiteral("true", JsonValue.Bool(true))
				'f' -> parseLiteral("false", JsonValue.Bool(false))
				'n' -> parseLiteral("null", JsonValue.Null)
				else -> {
					if (char == '-' || char.isDigit()) parseNumber() else fail("Unexpected character '$char'")
				}
			}
		}

		private fun parseObject(): JsonValue.Obj {
			index += 1
			skipWhitespace()
			val values = linkedMapOf<String, JsonValue>()
			if (peek('}')) {
				index += 1
				return JsonValue.Obj(values)
			}
			while (true) {
				skipWhitespace()
				if (!peek('"')) fail("Expected object key")
				val key = parseString()
				skipWhitespace()
				if (!peek(':')) fail("Expected ':' after object key")
				index += 1
				skipWhitespace()
				values[key] = parseValue()
				skipWhitespace()
				when {
					peek(',') -> index += 1
					peek('}') -> {
						index += 1
						return JsonValue.Obj(values)
					}
					else -> fail("Expected ',' or '}'")
				}
			}
		}

		private fun parseArray(): JsonValue.Arr {
			index += 1
			skipWhitespace()
			val values = mutableListOf<JsonValue>()
			if (peek(']')) {
				index += 1
				return JsonValue.Arr(values)
			}
			while (true) {
				skipWhitespace()
				values += parseValue()
				skipWhitespace()
				when {
					peek(',') -> index += 1
					peek(']') -> {
						index += 1
						return JsonValue.Arr(values)
					}
					else -> fail("Expected ',' or ']'")
				}
			}
		}

		private fun parseString(): String {
			index += 1
			val builder = StringBuilder()
			while (index < source.length) {
				val char = source[index]
				index += 1
				when (char) {
					'"' -> return builder.toString()
					'\\' -> {
						if (index >= source.length) fail("Unexpected end of escape sequence")
						when (val escape = source[index]) {
							'"' -> builder.append('"')
							'\\' -> builder.append('\\')
							'/' -> builder.append('/')
							'b' -> builder.append('\b')
							'f' -> builder.append('\u000C')
							'n' -> builder.append('\n')
							'r' -> builder.append('\r')
							't' -> builder.append('\t')
							'u' -> {
								if (index + 4 >= source.length) fail("Invalid unicode escape")
								val hex = source.substring(index + 1, index + 5)
								val code = hex.toIntOrNull(16) ?: fail("Invalid unicode escape")
								builder.append(code.toChar())
								index += 4
							}
							else -> fail("Invalid escape sequence '\\$escape'")
						}
						index += 1
					}
					else -> {
						if (char.code < 0x20) fail("Unescaped control character in string")
						builder.append(char)
					}
				}
			}
			fail("Unterminated string")
		}

		private fun parseNumber(): JsonValue {
			val start = index
			if (peek('-')) index += 1
			if (index >= source.length) fail("Invalid number")
			if (peek('0')) {
				index += 1
			} else if (source[index] in '1'..'9') {
				while (index < source.length && source[index].isDigit()) index += 1
			} else {
				fail("Invalid number")
			}
			var decimal = false
			if (peek('.')) {
				decimal = true
				index += 1
				if (index >= source.length || !source[index].isDigit()) fail("Invalid fraction")
				while (index < source.length && source[index].isDigit()) index += 1
			}
			if (index < source.length && (source[index] == 'e' || source[index] == 'E')) {
				decimal = true
				index += 1
				if (index < source.length && (source[index] == '+' || source[index] == '-')) index += 1
				if (index >= source.length || !source[index].isDigit()) fail("Invalid exponent")
				while (index < source.length && source[index].isDigit()) index += 1
			}
			val token = source.substring(start, index)
			if (!decimal) {
				val parsed = token.toLongOrNull()
				if (parsed != null) return JsonValue.Num(parsed)
			}
			val parsed = token.toDoubleOrNull() ?: fail("Invalid number")
			if (!parsed.isFinite()) fail("Non-finite number")
			if (parsed % 1.0 == 0.0 && kotlin.math.abs(parsed) <= 9.0e15) return JsonValue.Num(parsed.toLong())
			return JsonValue.Decimal(parsed)
		}

		private fun parseLiteral(text: String, value: JsonValue): JsonValue {
			if (!source.startsWith(text, index)) fail("Invalid literal")
			index += text.length
			return value
		}

		private fun skipWhitespace() {
			while (index < source.length && source[index] in " \t\n\r") index += 1
		}

		private fun peek(char: Char): Boolean = index < source.length && source[index] == char

		private fun fail(message: String): Nothing =
			throw JsonParseException("$message at offset $index")
	}
}
