import pg from "pg";
import bcrypt from "bcryptjs";

const { Pool } = pg;

// Railway fornisce DATABASE_URL automaticamente quando colleghi un database Postgres.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
});

// Crea le tabelle se non esistono e inserisce un admin iniziale.
export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL,
      email      TEXT UNIQUE NOT NULL,
      pw_hash    TEXT NOT NULL,
      role       TEXT NOT NULL DEFAULT 'user',
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS requests (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tipo        TEXT NOT NULL,           -- permesso | ferie | assenza
      mode        TEXT NOT NULL,           -- ore | giorni
      data_inizio DATE NOT NULL,
      data_fine   DATE NOT NULL,
      ora_inizio  TEXT,
      ora_fine    TEXT,
      note        TEXT DEFAULT '',
      stato       TEXT NOT NULL DEFAULT 'in_attesa',  -- in_attesa | approvata | respinta
      created_at  TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS worklogs (
      id       SERIAL PRIMARY KEY,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data     DATE NOT NULL,
      inizio   TEXT NOT NULL,
      fine     TEXT NOT NULL,
      pausa    INTEGER DEFAULT 0,
      ore      NUMERIC(5,2) NOT NULL,
      straordinari NUMERIC(5,2) DEFAULT 0,
      cantiere BOOLEAN DEFAULT false,
      nome_cantiere TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS detected (
      id       SERIAL PRIMARY KEY,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data     DATE NOT NULL,
      ore      NUMERIC(5,2) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (user_id, data)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject    TEXT NOT NULL,
      body       TEXT NOT NULL,
      read       BOOLEAN DEFAULT false,
      archived   BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    -- Timbratura in corso: una sessione attiva per utente.
    CREATE TABLE IF NOT EXISTS punch (
      user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      entrata       TIMESTAMPTZ NOT NULL,        -- momento dell'entrata
      stato         TEXT NOT NULL DEFAULT 'attivo', -- attivo | in_pausa | pausa_fissa
      pausa_totale  INTEGER DEFAULT 0,           -- minuti di pausa già accumulati
      pausa_inizio  TIMESTAMPTZ,                 -- se in pausa manuale, quando è iniziata
      pausa_fine    TIMESTAMPTZ                  -- se in pausa fissa, quando riprende in automatico
    );
  `);

  // Migrazione: aggiunge la colonna straordinari se il database è di una versione precedente.
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS straordinari NUMERIC(5,2) DEFAULT 0;`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS cantiere BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS nome_cantiere TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();`);
  // Fasce mattino/pomeriggio (opzionali, per chi registra a mano invece della timbratura)
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS mattino_inizio TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS mattino_fine TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS pomeriggio_inizio TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE worklogs ADD COLUMN IF NOT EXISTS pomeriggio_fine TEXT DEFAULT '';`);
  // Migrazione: aggiunge la colonna archived ai messaggi.
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT false;`);
  // Migrazione: colonna per la pausa fissa a conto alla rovescia.
  await pool.query(`ALTER TABLE punch ADD COLUMN IF NOT EXISTS pausa_fine TIMESTAMPTZ;`);
  // Una sola registrazione per utente e giorno. Se ci sono già doppioni, l'indice non viene creato
  // finché non si elimina la riga in più: il controllo in inserimento resta comunque attivo.
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS worklogs_user_day ON worklogs (user_id, data);`);
  } catch (e) {
    console.error("Indice univoco giornate non creato (ci sono registrazioni doppie):", e.message);
  }


  // Migrazione: stato account (attivo / in_attesa / rifiutato). I vecchi account restano attivi.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS stato TEXT DEFAULT 'attivo';`);
  // Chi ha registrato un'assenza per conto del dipendente (admin). Nullo per le richieste dei dipendenti.
  await pool.query(`ALTER TABLE requests ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;`);

  // Seed admin se il database è vuoto. Nessuna password predefinita: va impostata ADMIN_PASSWORD.
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM users");
  if (rows[0].n === 0) {
    const adminEmail = process.env.ADMIN_EMAIL;
    const adminPw = process.env.ADMIN_PASSWORD;
    if (!adminEmail || !adminPw || adminPw.length < 8) {
      console.error("Nessun utente nel database: imposta ADMIN_EMAIL e ADMIN_PASSWORD (minimo 8 caratteri) e riavvia per creare l'amministratore.");
    } else {
      const hash = await bcrypt.hash(adminPw, 10);
      await pool.query(
        "INSERT INTO users (name, email, pw_hash, role) VALUES ($1, $2, $3, 'admin')",
        ["Amministratore", adminEmail, hash]
      );
      console.log(`✓ Admin iniziale creato: ${adminEmail}`);
    }
  }

  // Promuovi l'utente specifico ad amministratore (una tantum).
  try {
    const promote = await pool.query(
      "UPDATE users SET role = 'admin' WHERE lower(email) = lower($1) AND role != 'admin' RETURNING id, email",
      ["caterina@covolo.com"]
    );
    if (promote.rowCount) {
      console.log(`✓ Utente promosso ad admin: ${promote.rows[0].email} (id ${promote.rows[0].id})`);
    }
  } catch (e) {
    console.error("Errore promozione admin:", e.message);
  }
}
