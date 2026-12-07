package app.pitwall.android

import android.content.SharedPreferences
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.preference.EditTextPreference
import androidx.preference.Preference
import androidx.preference.PreferenceFragmentCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class SettingsActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        title = getString(R.string.settings)
        if (savedInstanceState == null) {
            supportFragmentManager.beginTransaction().replace(R.id.settings, Prefs()).commit()
        }
    }

    override fun onSupportNavigateUp(): Boolean { finish(); return true }

    class Prefs : PreferenceFragmentCompat(), SharedPreferences.OnSharedPreferenceChangeListener {
        override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
            setPreferencesFromResource(R.xml.prefs, rootKey)
            findPreference<EditTextPreference>(Config.K_SITE)?.apply {
                if (text.isNullOrBlank()) text = BuildConfig.DEFAULT_SITE
            }
            findPreference<Preference>("version")?.summary = BuildConfig.VERSION_NAME
            findPreference<Preference>("check_server")?.setOnPreferenceClickListener { check(it); true }
            updateApiSummary()
        }

        private fun updateApiSummary() {
            val c = requireContext()
            findPreference<EditTextPreference>(Config.K_API)?.summary =
                Config.apiOverride(c).ifEmpty { getString(R.string.pref_api_follow, Config.prefs(c).getString(Config.K_API_CACHE, "") ?: "") }
        }

        /** Reads the server the app would use, and its schedule, right now. */
        private fun check(p: Preference) {
            val c = requireContext().applicationContext
            p.summary = getString(R.string.checking)
            CoroutineScope(Dispatchers.Main).launch {
                val msg = withContext(Dispatchers.IO) {
                    runCatching {
                        val api = Config.resolveApi(c)
                        if (api.isEmpty()) return@runCatching c.getString(R.string.check_no_api)
                        val info = ScheduleInfo.parse(Http.get("$api/api/schedule"))
                        ScheduleStore.save(c, info)
                        Alerts.arm(c, info)
                        NextRaceWidget.refreshAll(c)
                        c.getString(R.string.check_ok, api, ScheduleInfo.phaseLabel(info.phase), info.races.size)
                    }.getOrElse { c.getString(R.string.check_failed, it.message ?: it.javaClass.simpleName) }
                }
                if (isAdded) { p.summary = msg; updateApiSummary() }
            }
        }

        override fun onResume() {
            super.onResume()
            preferenceManager.sharedPreferences?.registerOnSharedPreferenceChangeListener(this)
        }

        override fun onPause() {
            preferenceManager.sharedPreferences?.unregisterOnSharedPreferenceChangeListener(this)
            super.onPause()
        }

        override fun onSharedPreferenceChanged(sp: SharedPreferences?, key: String?) {
            when (key) {
                Config.K_SITE, Config.K_API, Config.K_NOTIFY_QUALI, Config.K_NOTIFY_LIGHTS, Config.K_LEAD_MIN -> {
                    if (key == Config.K_SITE || key == Config.K_API) sp?.edit()?.remove(Config.K_API_CACHE)?.apply()
                    ScheduleSyncWorker.now(requireContext())
                    updateApiSummary()
                }
            }
        }
    }
}
