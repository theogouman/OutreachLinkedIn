import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "./helpers";
import { activiteDepuis, entonnoirDepuis } from "@/server/donnees";

describe.skipIf(!TEST_DATABASE_URL)("Statistiques : entonnoir par étape et activité par jour", () => {
  let db: TestDb;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await createTestDb();
    const prospect = async (cle: string, etape: string) => {
      const r = await db.pool.query(
        "insert into public.prospects (linkedin_url, url_normalisee, etape) values ($1, $1, $2) returning id",
        [`linkedin.com/in/${cle}`, etape],
      );
      ids[cle] = r.rows[0].id;
    };
    await prospect("aaa", "aucun");
    await prospect("bbb", "aucun");
    await prospect("ccc", "qualifie");
    await prospect("ddd", "gagne");
    // Perdu après avoir été qualifié : compte jusqu'à « Qualifié », pas au-delà.
    await prospect("eee", "perdu");
    await db.pool.query(
      `insert into public.actions (prospect_id, type, sortante, resultat, details)
       values ($1, 'changement_etape', false, 'succes', '{"vers":"qualifie"}')`,
      [ids.eee],
    );
    // Pas intéressé sans historique : aucune marche du pipeline.
    await prospect("fff", "pas_interesse");
    // Faits : bbb et ccc en relation, contactés (aaa aussi, par ses messages au journal) ; ccc a répondu après le premier envoi.
    await db.pool.query("update public.prospects set statut_relation = 'en_relation' where id = any($1)", [[ids.bbb, ids.ccc]]);
    for (const [cle, sens, quand] of [
      ["bbb", "sortant", "2026-11-01T10:00:00Z"],
      ["ccc", "sortant", "2026-11-01T10:00:00Z"],
      ["ccc", "entrant", "2026-11-02T10:00:00Z"],
    ] as const) {
      const conv = await db.pool.query(
        "insert into public.conversations (prospect_id, unipile_chat_id) values ($1, $2) on conflict do nothing returning id",
        [ids[cle], `chat-${cle}`],
      );
      const cid = conv.rows[0]?.id ?? (await db.pool.query("select id from public.conversations where unipile_chat_id = $1", [`chat-${cle}`])).rows[0].id;
      await db.pool.query("insert into public.messages (conversation_id, sens, texte, envoye_at) values ($1, $2, 'x', $3)", [cid, sens, quand]);
    }

    const action = (type: string, quand: string, resultat = "succes") =>
      db.pool.query(
        "insert into public.actions (prospect_id, type, sortante, resultat, created_at) values ($1, $2, true, $3, $4)",
        [ids.aaa, type, resultat, quand],
      );
    await action("invitation", "2026-11-02T08:00:00Z");
    await action("message", "2026-11-02T15:00:00Z");
    // 23 h 30 UTC = 0 h 30 à Paris le lendemain.
    await action("message", "2026-11-03T23:30:00Z");
    await action("lecture_profil", "2026-11-05T10:00:00Z");
    await action("message", "2026-11-05T11:00:00Z", "echec");
    await action("lecture_liste", "2026-11-05T12:00:00Z");
    await action("invitation", "2026-01-02T10:00:00Z"); // hors période
  });
  afterAll(async () => db?.drop());

  it("entonnoir : faits puis pipeline atteint, sorties à part", async () => {
    const e = await entonnoirDepuis(db.pool);
    const parCode = Object.fromEntries(e.etapes.map((x) => [x.code, x.valeur]));
    expect(e.etapes.map((x) => x.code)).toEqual(["prospects", "relation", "contactes", "repondu", "qualifie", "rdv_fixe", "gagne"]);
    expect(parCode).toEqual({ prospects: 6, relation: 2, contactes: 3, repondu: 1, qualifie: 3, rdv_fixe: 1, gagne: 1 });
    expect(e.sorties).toEqual([
      { code: "perdu", libelle: "Perdu", valeur: 1 },
      { code: "pas_interesse", libelle: "Pas intéressé", valeur: 1 },
    ]);
  });

  it("activité : actions LinkedIn réussies par jour (heure de Paris), sans les synchronisations", async () => {
    const a = await activiteDepuis(db.pool, new Date("2026-11-06T12:00:00Z"), 26);
    expect(a.jours).toEqual([
      { jour: "2026-11-02", total: 2, invitations: 1, messages: 1, lectures: 0 },
      { jour: "2026-11-04", total: 1, invitations: 0, messages: 1, lectures: 0 },
      { jour: "2026-11-05", total: 1, invitations: 0, messages: 0, lectures: 1 },
    ]);
    expect(a.debut).toBe("2026-05-11");
    expect(a.fin).toBe("2026-11-06");
    expect(a.joursActifs).toBe(3);
  });
});
