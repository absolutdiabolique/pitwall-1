package app.pitwall.android

import org.json.JSONObject

/** One race slot from /api/schedule (times are epoch seconds on the server's clock). */
data class Slot(val raceId: String, val qualiAt: Double, val revealAt: Double, val type: String, val name: String?) {
    /** The schedule page's own estimate: qualifying 15 min, grid 3 min, then lights out. */
    val lightsAt: Double get() = qualiAt + LIGHTS_AFTER_QUALI_S
    val label: String get() = name ?: (type.replaceFirstChar { it.uppercase() } + " track")

    companion object { const val LIGHTS_AFTER_QUALI_S = 1080.0 }
}

data class ScheduleInfo(val serverNow: Double, val phase: String?, val races: List<Slot>, val fetchedAtMs: Long) {
    /** Server clock minus phone clock, in seconds: alarms are set on the phone's clock. */
    val skewS: Double get() = serverNow - fetchedAtMs / 1000.0

    fun next(nowServer: Double): Slot? = races.filter { it.qualiAt > nowServer }.minByOrNull { it.qualiAt }

    /** The phone-clock time (ms) of a server-clock epoch second. */
    fun localMs(serverT: Double): Long = ((serverT - skewS) * 1000).toLong()

    fun serverNowAt(localMs: Long): Double = localMs / 1000.0 + skewS

    val isLive: Boolean get() = phase in LIVE_PHASES

    fun toJson(): String = JSONObject().apply {
        put("now", serverNow); put("phase", phase ?: JSONObject.NULL); put("fetched", fetchedAtMs)
        put("races", org.json.JSONArray().apply {
            races.forEach { s ->
                put(JSONObject().apply {
                    put("race_id", s.raceId); put("quali_at", s.qualiAt); put("reveal_at", s.revealAt)
                    put("type", s.type); s.name?.let { put("name", it) }
                })
            }
        })
    }.toString()

    companion object {
        val LIVE_PHASES = setOf("quali", "grid", "race", "results")

        fun phaseLabel(p: String?): String = when (p) {
            "quali" -> "Qualifying"
            "grid" -> "Grid forming"
            "race" -> "Racing"
            "results" -> "Results"
            "break" -> "Break"
            "overnight" -> "Overnight"
            null, "" -> "Off air"
            else -> p.replaceFirstChar { it.uppercase() }
        }

        /** Parses the server's /api/schedule body (or our own cached copy, which adds "fetched"). */
        fun parse(body: String, fetchedAtMs: Long = System.currentTimeMillis()): ScheduleInfo {
            val j = JSONObject(body)
            val arr = j.optJSONArray("races")
            val races = ArrayList<Slot>()
            if (arr != null) for (i in 0 until arr.length()) {
                val r = arr.optJSONObject(i) ?: continue
                val id = r.optString("race_id")
                if (id.isEmpty() || !r.has("quali_at")) continue
                races += Slot(
                    raceId = id,
                    qualiAt = r.optDouble("quali_at"),
                    revealAt = r.optDouble("reveal_at", r.optDouble("quali_at")),
                    type = r.optString("type", "race"),
                    name = r.optString("name").takeIf { it.isNotEmpty() },
                )
            }
            val fetched = if (j.has("fetched")) j.optLong("fetched") else fetchedAtMs
            val now = j.optDouble("now", fetched / 1000.0)
            val phase = if (j.isNull("phase")) null else j.optString("phase").ifEmpty { null }
            return ScheduleInfo(now, phase, races.sortedBy { it.qualiAt }, fetched)
        }
    }
}
