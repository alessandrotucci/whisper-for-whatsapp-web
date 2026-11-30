package io.github.alessandrotucci.whisperwa;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.BatteryManager;
import android.os.Build;
import android.util.Log;

/**
 * Opzione «Solo con il telefono in carica»: con l'opzione attiva e il telefono scollegato la coda
 * trascrive solo i vocali chiesti dall'utente ({@link Prefs#urgent}); gli altri restano in coda.
 *
 * <p>In carica vuol dire collegato a un caricatore (rete, USB o wireless), anche con la batteria
 * piena. Da Android 8 l'avviso di caricatore collegato non arriva alle app ferme, quindi la coda si
 * riavvia in due modi: un ricevitore registrato all'avvio del processo, che il servizio delle
 * notifiche tiene vivo quasi sempre, e come riserva {@link ChargingJob}, un lavoro di sistema che
 * parte quando il telefono è in carica e che si programma quando restano vocali in attesa.
 */
final class Power {

    private static final String TAG = "whisperwa";
    static final int JOB_ID = 4201;

    private Power() {
    }

    /** Vero se il telefono è collegato a un caricatore. */
    static boolean plugged(Context c) {
        Intent battery = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        return battery != null && battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
    }

    /** Vero se i vocali non chiesti dall'utente devono aspettare la ricarica. */
    static boolean waiting(Context c) {
        return Prefs.chargingOnly(c) && !plugged(c);
    }

    /** Collegato: riavvia la coda; scollegato: aggiorna le schermate. Si chiama una volta, in App. */
    static void register(Context app) {
        BroadcastReceiver r = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                boolean connected = Intent.ACTION_POWER_CONNECTED.equals(i.getAction());
                Log.i(TAG, connected ? "caricatore collegato" : "caricatore scollegato");
                TranscriptionQueue q = TranscriptionQueue.get(c);
                if (connected) q.kick();
                q.changed();
            }
        };
        IntentFilter f = new IntentFilter();
        f.addAction(Intent.ACTION_POWER_CONNECTED);
        f.addAction(Intent.ACTION_POWER_DISCONNECTED);
        if (Build.VERSION.SDK_INT >= 33) {
            app.registerReceiver(r, f, Context.RECEIVER_NOT_EXPORTED);
        } else {
            app.registerReceiver(r, f);
        }
    }

    /** Programma {@link ChargingJob} se non è già programmato. */
    static void scheduleJob(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null || js.getPendingJob(JOB_ID) != null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(c, ChargingJob.class))
                .setRequiresCharging(true)
                .build();
        int result = js.schedule(job);
        Log.i(TAG, "lavoro alla ricarica " + (result == JobScheduler.RESULT_SUCCESS ? "programmato" : "rifiutato"));
    }

    /** Toglie {@link ChargingJob}, quando non resta niente da aspettare. */
    static void cancelJob(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js != null && js.getPendingJob(JOB_ID) != null) js.cancel(JOB_ID);
    }
}
