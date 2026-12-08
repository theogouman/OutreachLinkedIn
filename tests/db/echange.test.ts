import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "./helpers";

/*
 * Axe « Échange » (migration 20261208000000_echange.sql) : déduit des messages, des conversations
 * et des actions « message », par déclencheurs, quel que soit le chemin d'écriture.
 */
describe.skipIf(!TEST_DATABASE_URL)("axe Échange", () => {
  let db: TestDb;
  let p: string;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => db?.drop());
  beforeEach(async () => {
    await db.pool.query("truncate public.prospects, public.conversations, public.actions cascade");
    p = (
      await db.pool.query(
        "insert into public.prospects (linkedin_url, url_normalisee, prenom, statut_relation) values ('https://www.linkedin.com/in/lea', 'linkedin.com/in/lea', 'Léa', 'en_relation') returning id",
      )
    ).rows[0].id;
  });

  const etat = async () =>
    (
      await db.pool.query(
        "select echange, envois_sans_reponse as n, premier_envoi_le is not null as premier, dernier_envoi_le is not null as dernier, derniere_reponse_le is not null as reponse from public.prospects where id = $1",
        [p],
      )
    ).rows[0];
  const conversation = async (synchro = true, prospect: string | null = p) =>
    (
      await db.pool.query(
        "insert into public.conversations (unipile_chat_id, prospect_id, dernier_message_at, messages_synchro_le) values ($1, $2, now(), $3) returning id",
        [`chat-${crypto.randomUUID()}`, prospect, synchro ? new Date() : null],
      )
    ).rows[0].id as string;
  const message = (conv: string, sens: "sortant" | "entrant", ilYa: string) =>
    db.pool.query(
      `insert into public.messages (conversation_id, unipile_message_id, sens, texte, envoye_at) values ($1, $2, $3, 'texte', now() - $4::interval)`,
      [conv, crypto.randomUUID(), sens, ilYa],
    );

  it("aucun échange connu, puis contacté, relancé, réponse à traiter, en discussion", async () => {
    expect(await etat()).toEqual({ echange: "aucun", n: 0, premier: false, dernier: false, reponse: false });
    const c = await conversation();
    expect((await etat()).echange).toBe("aucun"); // conversation lue, vide
    await message(c, "sortant", "10 days");
    expect(await etat()).toMatchObject({ echange: "contacte", n: 1, premier: true, dernier: true, reponse: false });
    await message(c, "sortant", "2 days");
    expect(await etat()).toMatchObject({ echange: "contacte", n: 2 });
    await message(c, "entrant", "1 day");
    expect(await etat()).toMatchObject({ echange: "a_repondre", n: 0, reponse: true });
    await message(c, "sortant", "1 hour");
    expect(await etat()).toMatchObject({ echange: "en_discussion", n: 1 });
  });

  it("la personne a écrit en premier : à répondre", async () => {
    await message(await conversation(), "entrant", "3 days");
    expect(await etat()).toMatchObject({ echange: "a_repondre", premier: false });
  });

  it("conversation connue dont l'historique n'est pas encore lu : à vérifier, jusqu'à la synchronisation", async () => {
    const c = await conversation(false);
    expect((await etat()).echange).toBe("a_verifier");
    // Synchronisation : messages repris, conversation marquée lue.
    await message(c, "sortant", "400 days");
    await db.pool.query("update public.conversations set messages_synchro_le = now() where id = $1", [c]);
    expect((await etat()).echange).toBe("contacte");
    // Historique lu et vide : aucun échange.
    await db.pool.query("truncate public.conversations cascade");
    const vide = await conversation(false);
    await db.pool.query("update public.conversations set messages_synchro_le = now() where id = $1", [vide]);
    expect((await etat()).echange).toBe("aucun");
  });

  it("message envoyé connu par l'historique des actions seulement (import) ; échec ignoré", async () => {
    await db.pool.query("insert into public.actions (prospect_id, type, sortante, resultat) values ($1, 'message', true, 'echec')", [p]);
    expect((await etat()).echange).toBe("aucun");
    await db.pool.query("insert into public.actions (prospect_id, type, sortante, resultat) values ($1, 'message', true, 'succes')", [p]);
    expect(await etat()).toMatchObject({ echange: "contacte", n: 1 });
  });

  it("conversation détachée ou supprimée : l'échange suit", async () => {
    const c = await conversation();
    await message(c, "sortant", "1 day");
    expect((await etat()).echange).toBe("contacte");
    await db.pool.query("update public.conversations set prospect_id = null where id = $1", [c]);
    expect((await etat()).echange).toBe("aucun");
    await db.pool.query("update public.conversations set prospect_id = $1 where id = $2", [p, c]);
    expect((await etat()).echange).toBe("contacte");
    await db.pool.query("delete from public.conversations where id = $1", [c]);
    expect((await etat()).echange).toBe("aucun");
  });

  it("valeur hors liste refusée ; la fonction de calcul n'est pas appelable par l'interface", async () => {
    await expect(db.pool.query("update public.prospects set echange = 'pirate' where id = $1", [p])).rejects.toThrow();
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      await c.query("set local role authenticated");
      await expect(c.query("select private.recalculer_echange(array[$1::uuid])", [p])).rejects.toThrow();
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});
