package app.pitwall.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScheduleTest {
    private val body = """
        {"now": 1000.0, "phase": "quali", "revealed": null, "races": [
          {"race_id": "2026-12-06-1500", "quali_at": 900, "reveal_at": 0, "type": "classic", "name": "Silverline"},
          {"race_id": "2026-12-06-1630", "quali_at": 6300, "reveal_at": 3000, "type": "street"},
          {"race_id": "bad"}
        ]}
    """.trimIndent()

    @Test fun parsesServerSchedule() {
        val s = ScheduleInfo.parse(body, fetchedAtMs = 400_000)
        assertEquals(2, s.races.size)
        assertEquals("quali", s.phase)
        assertTrue(s.isLive)
        assertEquals("Silverline", s.races[0].label)
        assertEquals("Street track", s.races[1].label)
        assertEquals(600.0, s.skewS, 1e-9)                       // server runs 600 s ahead of the phone
        assertEquals("2026-12-06-1630", s.next(1000.0)!!.raceId)
        assertEquals((6300.0 - 600.0) * 1000, s.localMs(6300.0).toDouble(), 1e-6)
        assertEquals(1980.0, s.races[0].lightsAt, 1e-9)
    }

    @Test fun cacheRoundTrips() {
        val s = ScheduleInfo.parse(body, fetchedAtMs = 400_000)
        val back = ScheduleInfo.parse(s.toJson())
        assertEquals(s, back)
    }

    @Test fun nullPhaseIsOffAir() {
        val s = ScheduleInfo.parse("""{"now": 5, "phase": null, "races": []}""")
        assertNull(s.phase)
        assertEquals("Off air", ScheduleInfo.phaseLabel(s.phase))
        assertNull(s.next(0.0))
    }

    @Test fun readsTheSitesConfigJs() {
        assertEquals("https://example.ts.net", Config.parseConfigJs("window.PITWALL_API = \"https://example.ts.net/\";"))
        assertEquals("https://x.up.railway.app", Config.parseConfigJs("window.PITWALL_API='https://x.up.railway.app'"))
        assertNull(Config.parseConfigJs("// nothing here"))
    }
}
