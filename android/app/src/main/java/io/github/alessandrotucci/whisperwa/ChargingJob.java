package io.github.alessandrotucci.whisperwa;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.util.Log;

/**
 * Lavoro di sistema che parte con il telefono in carica e riavvia la coda: riserva di
 * {@link Power#register} per quando il processo era fermo al collegamento del caricatore. Resta
 * aperto finché la coda lavora, così il sistema non congela il processo nel frattempo.
 */
public final class ChargingJob extends JobService {

    private static final String TAG = "whisperwa";

    private Runnable watcher;

    @Override
    public boolean onStartJob(JobParameters params) {
        Log.i(TAG, "lavoro alla ricarica avviato");
        TranscriptionQueue q = TranscriptionQueue.get(this);
        q.kick();
        if (!q.isDraining()) return false;
        watcher = () -> {
            if (q.isDraining()) return;
            q.removeListener(watcher);
            jobFinished(params, false);
        };
        q.addListener(watcher);
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        if (watcher != null) TranscriptionQueue.get(this).removeListener(watcher);
        // La coda prosegue da sola; se resta lavoro in attesa si riprogramma alla fine del ciclo.
        return false;
    }
}
