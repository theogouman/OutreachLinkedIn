import { personnesAssocieesDepuis, type PersonneAssociee } from "@/server/associations";
import { CONDITION_MASQUEE } from "@/server/inbox-crm";
import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import { detailsAffichables } from "@/lib/listes";
import { profilAffichable, type ProfilLinkedIn } from "@/lib/profil-linkedin";
import { lienProfilLinkedIn } from "@/lib/linkedin-url";
import { notificationsDepuis } from "./notifications";
import { exigerUtilisateur } from "./auth";
import { poolServeur } from "./db";
import { envUnipile } from "./env-serveur";
import { chargerContexte } from "./queue/worker";
import { dernierRetrait, notesInvitationRestantes } from "./mutations";
import { reinvitationPossibleLe } from "@/lib/invitation";
import { vuesDepuis } from "./vues";
import { adressePhoto } from "@/lib/photos";
import { automatisationsDepuis } from "./automatisations/lecture";
import { TYPES_QUOTA, type TypeQuota } from "@/lib/plafonds";
import { termesRecherche, TRANSLATE_DE, TRANSLATE_VERS } from "@/lib/recherche";
import { jourParis as jourParisDe, LISTES_TRAVAIL, parametresTravail, predicatTravailSql, type ListeTravail } from "@/lib/filtres/travail";

/**
 * Couche d'accès aux données pour l'interface. Chaque fonction exportée vérifie
 * d'abord la session ET l'autorisation (exigerUtilisateur), puis lit en base.
 * Les fonctions « …Depuis » (sans contrôle) servent aux tests.
 */

// ─── Jauge de quotas et état de la file ───────────────────────────────────────

export interface EtatOutil {
  quotas: Record<
    TypeQuota,
    {
      plafond: { jour: number | null; semaine: number | null; mois: number | null };
      compteur: { jour: number; semaine: number; mois: number };
      gelJusqua: Date | null;
      gele: boolean;
    }
  >;
  arretDurgence: boolean;
  enAttente: number;
  incertaines: number;
  etatFile: "en_cours" | "en_pause" | "gele";
  modeSimule: boolean;
  nonLus: number;
}

export async function etatOutilDepuis(pool: Pool, maintenant = new Date()): Promise<EtatOutil> {
  const ctx = await chargerContexte(pool, maintenant);
  const f = await pool.query(
    `select count(*) filter (where statut = 'en_attente')::int as en_attente,
            count(*) filter (where statut = 'incertaine')::int as incertaines,
            (select count(*) from public.conversations c left join public.prospects p on p.id = c.prospect_id
              where c.non_lu and not ${CONDITION_MASQUEE})::int as non_lus
       from public.taches`,
  );
  const quotas = {} as EtatOutil["quotas"];
  for (const t of TYPES_QUOTA) {
    const gelJusqua = ctx.quotas[t].gelJusqua;
    quotas[t] = {
      plafond: ctx.quotas[t].plafond,
      compteur: ctx.compteurs[t],
      gelJusqua,
      gele: !!gelJusqua && gelJusqua.getTime() > maintenant.getTime(),
    };
  }
  const unGel = TYPES_QUOTA.some((t) => quotas[t].gele);
  return {
    quotas,
    arretDurgence: ctx.reglages.arretDurgence,
    enAttente: f.rows[0].en_attente,
    incertaines: f.rows[0].incertaines,
    etatFile: ctx.reglages.arretDurgence ? "en_pause" : unGel ? "gele" : "en_cours",
    modeSimule: envUnipile().mode === "simule",
    nonLus: f.rows[0].non_lus,
  };
}

export async function etatOutil() {
  await exigerUtilisateur();
  return etatOutilDepuis(poolServeur());
}

// ─── Prospects ────────────────────────────────────────────────────────────────

export { filtresProspectsSchema, type FiltresProspects } from "@/lib/filtres/prospects";
import { TRI_DEFAUT, type ChampTri, type FiltresProspects, type Tri } from "@/lib/filtres/prospects";

export interface LigneProspect {
  id: string;
  prenom: string | null;
  nom: string | null;
  poste: string | null;
  entreprise: string | null;
  linkedinUrl: string;
  listeOrigine: string | null;
  statutRelation: string;
  etape: string;
  prochaineRelance: string | null;
  /** Entrée en relation (lien LinkedIn le plus récent) et dernier message, jours de Paris (AAAA-MM-JJ). */
  relationLe: string | null;
  dernierMessageLe: string | null;
  /** Axe « Échange » (src/lib/echange.ts), dernier envoi (jour de Paris), envois depuis la dernière réponse. */
  echange: string;
  dernierEnvoiLe: string | null;
  envoisSansReponse: number;
  /** Ajout dans l'outil, UTC « AAAA-MM-JJTHH:MM:SS.ffffff » (tri). */
  ajouteLe: string;
  identifie: boolean;
  /** Photo de profil servie par l'outil (null : initiales). */
  photo: string | null;
}

export const TAILLE_PAGE = 50;

/*
 * Tri de la liste (même règle que trierLocalement, src/lib/filtres/prospects.ts) : fragments SQL
 * constants, choisis par le champ et le sens déjà validés par Zod (liste fermée) ; aucune valeur
 * reçue n'est insérée dans la requête. Textes normalisés ($5 / $6 : TRANSLATE_DE / TRANSLATE_VERS),
 * comparés octet par octet (collate "C"), valeurs vides en dernier, départage nom, prénom, id.
 */
const EXPRESSIONS_TRI: Record<Exclude<ChampTri, "nom">, string> = {
  entreprise: `translate(lower(entreprise), $5, $6) collate "C"`,
  etape: "(select e.ordre from public.etapes e where e.code = base.etape)",
  relance: `relance_le collate "C"`,
  relation: `relation_le collate "C"`,
  message: `message_le collate "C"`,
  ajout: `ajoute_le collate "C"`,
};

function ordreSql(tri: Tri | undefined): string {
  const t = tri ?? TRI_DEFAUT;
  const sens = t.sens === "desc" ? "desc" : "asc";
  if (t.champ === "nom") return `nom_tri ${sens}, prenom_tri ${sens}, id`;
  return `${EXPRESSIONS_TRI[t.champ]} ${sens} nulls last, nom_tri, prenom_tri, id`;
}

export async function prospectsDepuis(pool: Pool, filtres: FiltresProspects, aujourdhui = jourParisDe()) {
  // Conditions du panneau « Filtres » (validées par Zod), toutes en ET ; même règle que
  // correspondCondition (src/lib/filtres/prospects.ts). Dates en jours de Paris (AAAA-MM-JJ).
  const r = await pool.query(
    `with base as (
       select p.*, to_char(p.prochaine_relance, 'YYYY-MM-DD') as relance_le,
              (select to_char(max(l.date_lien) at time zone 'Europe/Paris', 'YYYY-MM-DD') from public.liens_linkedin l
                where l.type = 'relation'
                  and (l.url_normalisee = p.url_normalisee or (p.provider_id is not null and l.provider_id = p.provider_id))) as relation_le,
              (select to_char(max(c.dernier_message_at) at time zone 'Europe/Paris', 'YYYY-MM-DD') from public.conversations c
                where c.prospect_id = p.id) as message_le,
              to_char(p.dernier_envoi_le at time zone 'Europe/Paris', 'YYYY-MM-DD') as envoi_le,
              to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as ajoute_le,
              translate(lower(coalesce(p.nom, '')), $5, $6) collate "C" as nom_tri,
              translate(lower(coalesce(p.prenom, '')), $5, $6) collate "C" as prenom_tri
         from public.prospects p
     )
     select id, prenom, nom, poste, entreprise, linkedin_url, liste_origine, statut_relation, etape,
            relance_le as prochaine_relance, relation_le, message_le, envoi_le, echange, envois_sans_reponse, ajoute_le, provider_id is not null as identifie,
            photo_maj, count(*) over ()::int as total
       from base
      where not exists (
              select 1 from jsonb_array_elements($1::jsonb) as c
               where not (
                 case c->>'champ'
                   when 'statut' then (statut_relation::text = any(array(select jsonb_array_elements_text(c->'valeurs')))) = (c->>'op' = 'est')
                   when 'echange' then (echange = any(array(select jsonb_array_elements_text(c->'valeurs')))) = (c->>'op' = 'est')
                   when 'etape' then (etape = any(array(select jsonb_array_elements_text(c->'valeurs')))) = (c->>'op' = 'est')
                   when 'liste' then coalesce(liste_origine = any(array(select jsonb_array_elements_text(c->'valeurs'))), false) = (c->>'op' = 'est')
                   else coalesce(
                     (case c->>'champ' when 'relance' then relance_le when 'relation' then relation_le when 'envoi' then envoi_le else message_le end)
                       between coalesce(c->>'du', '0000-01-01') and coalesce(c->>'au', '9999-12-31'),
                     false)
                 end)
            )
        and not exists (
              select 1 from unnest($2::text[]) as terme
               where position(terme in translate(lower(concat_ws(' ', prenom, nom, entreprise, poste)), $5, $6)) = 0
            )
        and ($7::text is null or ${predicatTravailSql("$7::text", 8)})
      order by ${ordreSql(filtres.tri)}
      limit $3 offset $4`,
    [
      JSON.stringify(filtres.conditions ?? []),
      termesRecherche(filtres.recherche ?? ""),
      TAILLE_PAGE,
      (filtres.page - 1) * TAILLE_PAGE,
      TRANSLATE_DE,
      TRANSLATE_VERS,
      filtres.travail ?? null,
      ...parametresTravail(aujourdhui),
    ],
  );
  const lignes: LigneProspect[] = r.rows.map((x) => ({
    id: x.id,
    prenom: x.prenom,
    nom: x.nom,
    poste: x.poste,
    entreprise: x.entreprise,
    linkedinUrl: x.linkedin_url,
    listeOrigine: x.liste_origine,
    statutRelation: x.statut_relation,
    etape: x.etape,
    prochaineRelance: x.prochaine_relance,
    relationLe: x.relation_le,
    dernierMessageLe: x.message_le,
    echange: x.echange,
    dernierEnvoiLe: x.envoi_le,
    envoisSansReponse: x.envois_sans_reponse,
    ajouteLe: x.ajoute_le,
    identifie: x.identifie,
    photo: adressePhoto(x.id, x.photo_maj),
  }));
  return { lignes, total: (r.rows[0]?.total as number | undefined) ?? 0 };
}

/** Nombre de prospects dans chaque liste de travail (pastilles de la page Prospects). */
export async function comptesTravailDepuis(pool: Pool, aujourdhui = jourParisDe()): Promise<Record<ListeTravail, number>> {
  const r = await pool.query(
    `with base as (
       select statut_relation, etape, echange, envois_sans_reponse,
              to_char(dernier_envoi_le at time zone 'Europe/Paris', 'YYYY-MM-DD') as envoi_le
         from public.prospects
     )
     select l.liste, count(b.*) filter (where ${predicatTravailSql("l.liste", 1)})::int as n
       from unnest($5::text[]) as l(liste) cross join base b
      group by l.liste`,
    [...parametresTravail(aujourdhui), [...LISTES_TRAVAIL]],
  );
  const comptes = Object.fromEntries(LISTES_TRAVAIL.map((l) => [l, 0])) as Record<ListeTravail, number>;
  for (const x of r.rows) comptes[x.liste as ListeTravail] = x.n;
  return comptes;
}

export async function comptesTravail() {
  await exigerUtilisateur();
  return comptesTravailDepuis(poolServeur());
}

export async function prospects(filtres: FiltresProspects) {
  await exigerUtilisateur();
  return prospectsDepuis(poolServeur(), filtres);
}

export async function referentielsDepuis(pool: Pool) {
  const [etapes, listes] = await Promise.all([
    pool.query("select code, libelle from public.etapes order by ordre"),
    pool.query("select distinct liste_origine from public.prospects where liste_origine is not null order by 1"),
  ]);
  return {
    etapes: etapes.rows as { code: string; libelle: string }[],
    listes: listes.rows.map((r) => r.liste_origine as string),
  };
}

export async function referentiels() {
  await exigerUtilisateur();
  return referentielsDepuis(poolServeur());
}

// ─── Vues de la liste Prospects ───────────────────────────────────────────────

export async function vues() {
  await exigerUtilisateur();
  return vuesDepuis(poolServeur());
}

// ─── Fiche prospect ───────────────────────────────────────────────────────────

export interface EvenementHistorique {
  date: Date;
  type: string;
  resultat: string | null;
  enFile: boolean;
  /** Action d'une automatisation (Workflow), pas une demande de l'utilisateur. */
  auto: boolean;
}

export interface FicheProspect extends Omit<LigneProspect, "relationLe" | "dernierMessageLe" | "ajouteLe"> {
  notes: string | null;
  /** Informations propres à la liste d'origine, déjà filtrées et revalidées (src/lib/listes.ts). */
  informationsListe: ReturnType<typeof detailsAffichables>;
  historique: EvenementHistorique[];
  /** Profil LinkedIn issu d'un enrichissement externe, revalidé (src/lib/profil-linkedin.ts). */
  profil: ProfilLinkedIn | null;
  /** Invitation depuis la fiche : déjà en file ?, notes encore possibles ce mois-ci (null : sans plafond). */
  invitation: {
    enFile: boolean;
    notesRestantes: number | null;
    plafondNotes: number | null;
    /** Retrait récent : date à partir de laquelle LinkedIn accepte une nouvelle invitation (null : aucune attente). */
    possibleLe: Date | null;
    /** Ajouté depuis l'Inbox, lecture de profil pas encore faite : relation inconnue, pas d'invitation proposée. */
    relationAVerifier: boolean;
  };
  /** Relance automatique des invitations (Workflow) : où en est ce prospect (null : pas suivi). */
  relance: { etat: string; prochaineLe: Date | null; cycle: number } | null;
  /** Étapes du pipeline, dans l'ordre : choix possibles pour changer l'étape à la main. */
  etapes: { code: string; libelle: string }[];
  /** Personnes associées (même groupe) et suggestions (même entreprise, hors groupe). */
  associes: PersonneAssociee[];
  suggestions: PersonneAssociee[];
}

export async function ficheProspectDepuis(pool: Pool, id: unknown, maintenant = new Date()): Promise<FicheProspect | null> {
  const parse = z.uuid().safeParse(id);
  if (!parse.success) return null;
  const p = await pool.query(
    `select id, prenom, nom, poste, entreprise, linkedin_url, liste_origine, statut_relation, etape, notes, details, photo_maj,
            echange, envois_sans_reponse, to_char(dernier_envoi_le at time zone 'Europe/Paris', 'YYYY-MM-DD') as envoi_le,
            to_char(prochaine_relance, 'YYYY-MM-DD') as prochaine_relance, provider_id is not null as identifie,
            exists (select 1 from public.taches t where t.prospect_id = prospects.id and t.type_action = 'invitation'
                     and t.statut in ('en_attente', 'en_cours', 'incertaine')) as invitation_en_file,
            exists (select 1 from public.taches t where t.prospect_id = prospects.id and t.type_action = 'lecture_profil'
                     and t.payload ? 'ajout_crm' and t.statut in ('en_attente', 'en_cours')) as relation_a_verifier
       from public.prospects where id = $1`,
    [parse.data],
  );
  if (!p.rowCount) return null;
  const h = await pool.query(
    `select a.created_at as date, a.type, a.resultat, false as en_file,
            exists (select 1 from public.taches t where t.id = a.tache_id and t.automatisation_id is not null) as auto
       from public.actions a where a.prospect_id = $1
     union all
     select coalesce(depart_estime, executer_apres), type_action::text, null, true, automatisation_id is not null
       from public.taches where prospect_id = $1 and statut in ('en_attente', 'en_cours', 'incertaine')
     order by 1 desc limit 100`,
    [parse.data],
  );
  const relance = await pool.query(
    `select s.etat, s.prochaine_decision_le, s.cycle from public.suivis_automatisation s
       join public.automatisations a on a.id = s.automatisation_id and a.code = 'relance_invitations'
      where s.prospect_id = $1`,
    [parse.data],
  );
  const profil = await pool.query(
    `select lu_le, titre, localisation, a_propos, email, relations, abonnes, entreprise, experiences, formation, avant
       from public.profils_linkedin where prospect_id = $1`,
    [parse.data],
  );
  const notes = await notesInvitationRestantes(pool, maintenant);
  const etapes = await pool.query("select code, libelle from public.etapes order by ordre");
  const associations = await personnesAssocieesDepuis(pool, parse.data);
  const x = p.rows[0];
  return {
    profil: profilAffichable(profil.rows[0] ?? null),
    invitation: {
      enFile: x.invitation_en_file,
      notesRestantes: notes.restantes,
      plafondNotes: notes.plafond,
      possibleLe: reinvitationPossibleLe(await dernierRetrait(pool, parse.data), maintenant),
      relationAVerifier: x.relation_a_verifier,
    },
    id: x.id,
    prenom: x.prenom,
    nom: x.nom,
    poste: x.poste,
    entreprise: x.entreprise,
    linkedinUrl: x.linkedin_url,
    listeOrigine: x.liste_origine,
    statutRelation: x.statut_relation,
    etape: x.etape,
    prochaineRelance: x.prochaine_relance,
    echange: x.echange,
    dernierEnvoiLe: x.envoi_le,
    envoisSansReponse: x.envois_sans_reponse,
    identifie: x.identifie,
    photo: adressePhoto(x.id, x.photo_maj),
    notes: x.notes,
    informationsListe: detailsAffichables(x.liste_origine, x.details),
    historique: h.rows.map((r) => ({ date: r.date, type: r.type, resultat: r.resultat, enFile: r.en_file, auto: r.auto })),
    etapes: etapes.rows as { code: string; libelle: string }[],
    associes: associations.associes,
    suggestions: associations.suggestions,
    relance: relance.rows[0] ? { etat: relance.rows[0].etat, prochaineLe: relance.rows[0].prochaine_decision_le, cycle: relance.rows[0].cycle } : null,
  };
}

export async function ficheProspect(id: unknown) {
  await exigerUtilisateur();
  return ficheProspectDepuis(poolServeur(), id);
}

// ─── File d'attente ───────────────────────────────────────────────────────────

export interface LigneTache {
  id: string;
  ordre: number;
  type: string;
  statut: string;
  prospect: string | null;
  motif: string | null;
  departEstime: Date | null;
  executerApres: Date;
  derniereErreur: string | null;
  texte: string | null;
}

export async function fileDepuis(pool: Pool): Promise<LigneTache[]> {
  const r = await pool.query(
    `select t.id, t.ordre, t.type_action, t.statut, t.motif_attente, t.depart_estime, t.executer_apres,
            t.derniere_erreur, t.payload ->> 'texte' as texte,
            nullif(concat_ws(' ', p.prenom, p.nom), '') as prospect
       from public.taches t left join public.prospects p on p.id = t.prospect_id
      where t.statut in ('en_attente', 'en_cours', 'incertaine')
      order by (t.statut = 'incertaine') desc, t.ordre
      limit 500`,
  );
  return r.rows.map((x) => ({
    id: x.id,
    ordre: Number(x.ordre),
    type: x.type_action,
    statut: x.statut,
    prospect: x.prospect,
    motif: x.motif_attente,
    departEstime: x.depart_estime,
    executerApres: x.executer_apres,
    derniereErreur: x.derniere_erreur,
    texte: x.texte,
  }));
}

export async function fileAttente() {
  await exigerUtilisateur();
  return fileDepuis(poolServeur());
}

// ─── Réglages ─────────────────────────────────────────────────────────────────

export async function reglagesDepuis(pool: Pool) {
  const r = await pool.query(
    "select plages, delai_min_s, delai_max_s, cadence_relances, arret_d_urgence from public.reglages where id",
  );
  const q = await pool.query("select type_quota, plafond_jour, plafond_semaine, plafond_mois from public.quotas");
  return {
    plages: r.rows[0].plages as { jours: number[]; creneaux: { debut: string; fin: string }[] },
    delaiMinS: r.rows[0].delai_min_s as number,
    delaiMaxS: r.rows[0].delai_max_s as number,
    cadence: r.rows[0].cadence_relances as { relance_1_jours: number; relance_2_jours: number },
    arretDurgence: r.rows[0].arret_d_urgence as boolean,
    plafonds: Object.fromEntries(
      q.rows.map((x) => [x.type_quota, { jour: x.plafond_jour, semaine: x.plafond_semaine, mois: x.plafond_mois }]),
    ) as Record<TypeQuota, { jour: number | null; semaine: number | null; mois: number | null }>,
  };
}

export async function reglages() {
  await exigerUtilisateur();
  return reglagesDepuis(poolServeur());
}

// ─── Inbox ────────────────────────────────────────────────────────────────────

export { filtresInboxSchema, type FiltresInbox } from "@/lib/filtres/inbox";
import { filtresInboxSchema, type FiltresInbox } from "@/lib/filtres/inbox";

export interface LigneConversation {
  id: string;
  prospectId: string | null;
  nom: string;
  sousTitre: string | null;
  etape: string | null;
  apercu: string;
  dernierSens: "entrant" | "sortant";
  dernierMessageAt: Date | null;
  nonLu: boolean;
  /** Personne masquée (« Ne plus afficher ») : visible seulement avec le filtre « Masquées ». */
  masquee: boolean;
  photo: string | null;
}

export const TAILLE_PAGE_INBOX = 100;

/** Conversations de l'Inbox selon les filtres (standard src/lib/filtres : mêmes règles qu'en local). */
export async function inboxDepuis(pool: Pool, filtres: FiltresInbox): Promise<{ lignes: LigneConversation[]; total: number }> {
  const r = await pool.query(
    `with conv as (
       select c.id, c.prospect_id, c.non_lu, c.dernier_message_at,
              coalesce(nullif(concat_ws(' ', p.prenom, p.nom), ''), c.interlocuteur_nom, 'Contact LinkedIn') as nom,
              coalesce(nullif(concat_ws(' · ', p.poste, p.entreprise), ''), c.interlocuteur_titre) as sous_titre, p.etape,
              p.photo_maj, c.photo_maj as photo_conv_maj,
              coalesce(m.texte, '') as apercu, coalesce(m.sens, 'sortant') as dernier_sens,
              ${CONDITION_MASQUEE} as masquee
         from public.conversations c
         left join public.prospects p on p.id = c.prospect_id
         left join lateral (
           select texte, sens from public.messages where conversation_id = c.id order by envoye_at desc limit 1
         ) m on true
     )
     select *, count(*) over ()::int as total
       from conv
      where (not $1::boolean or non_lu)
        and (not $2::boolean or dernier_sens = 'entrant')
        and (not $3::boolean or prospect_id is null)
        and masquee = $9::boolean
        and not exists (
              select 1 from unnest($4::text[]) as terme
               where position(terme in translate(lower(concat_ws(' ', nom, sous_titre, apercu)), $5, $6)) = 0
            )
      order by dernier_message_at desc nulls last, id
      limit $7 offset $8`,
    [
      filtres.nonLus === "oui",
      filtres.aTraiter === "oui",
      filtres.horsCrm === "oui",
      termesRecherche(filtres.recherche ?? ""),
      TRANSLATE_DE,
      TRANSLATE_VERS,
      TAILLE_PAGE_INBOX,
      (filtres.page - 1) * TAILLE_PAGE_INBOX,
      filtres.masquees === "oui",
    ],
  );
  const lignes = r.rows.map((x) => ({
    id: x.id,
    prospectId: x.prospect_id,
    nom: x.nom,
    sousTitre: x.sous_titre,
    etape: x.etape,
    apercu: x.apercu,
    dernierSens: x.dernier_sens,
    dernierMessageAt: x.dernier_message_at,
    nonLu: x.non_lu,
    masquee: x.masquee,
    photo: x.prospect_id ? adressePhoto(x.prospect_id, x.photo_maj) : adressePhoto(x.id, x.photo_conv_maj),
  }));
  return { lignes, total: r.rows[0]?.total ?? 0 };
}

export async function inbox(filtres: unknown) {
  await exigerUtilisateur();
  return inboxDepuis(poolServeur(), filtresInboxSchema.parse(filtres));
}

export interface MessageFil {
  id: string;
  sens: "entrant" | "sortant";
  texte: string;
  envoyeAt: Date;
  /** « envoye » pour l'historique ; les messages encore dans la file portent leur état. */
  statut: "envoye" | "en_file" | "en_cours" | "incertain";
  /** Message envoyé lu par l'interlocuteur (accusé de lecture LinkedIn). */
  lu: boolean;
}

/**
 * Fil d'une conversation (par son id, ou la plus récente d'un prospect). Pour un prospect sans
 * conversation, renvoie un fil vide (id null) avec ses premiers messages encore en file.
 */
export async function filDepuis(pool: Pool, cle: { conversationId?: unknown; prospectId?: unknown }) {
  const conv = z.uuid().safeParse(cle.conversationId);
  const prospect = z.uuid().safeParse(cle.prospectId);
  if (!conv.success && !prospect.success) return null;
  const c = await pool.query(
    `select c.id, c.prospect_id, c.non_lu, p.photo_maj, c.photo_maj as photo_conv_maj, c.interlocuteur_public_identifier,
            ${CONDITION_MASQUEE} as masquee,
            coalesce(nullif(concat_ws(' ', p.prenom, p.nom), ''), c.interlocuteur_nom, 'Contact LinkedIn') as nom,
            coalesce(nullif(concat_ws(' · ', p.poste, p.entreprise), ''), c.interlocuteur_titre) as sous_titre
       from public.conversations c left join public.prospects p on p.id = c.prospect_id
      where ($1::uuid is not null and c.id = $1) or ($2::uuid is not null and c.prospect_id = $2)
      order by c.dernier_message_at desc nulls last limit 1`,
    [conv.success ? conv.data : null, prospect.success ? prospect.data : null],
  );
  const x = c.rows[0];
  let entete: {
    id: string | null;
    prospectId: string | null;
    nom: string;
    sousTitre: string | null;
    nonLu: boolean;
    masquee: boolean;
    photo: string | null;
    /** Interlocuteur hors CRM : lien LinkedIn reconstruit depuis son identifiant public (carte d'infos). */
    lienLinkedIn: string | null;
  };
  if (x) {
    entete = {
      id: x.id,
      prospectId: x.prospect_id,
      nom: x.nom,
      sousTitre: x.sous_titre,
      nonLu: x.non_lu,
      masquee: x.masquee,
      photo: x.prospect_id ? adressePhoto(x.prospect_id, x.photo_maj) : adressePhoto(x.id, x.photo_conv_maj),
      lienLinkedIn: x.prospect_id ? null : lienProfilLinkedIn(x.interlocuteur_public_identifier ? `https://www.linkedin.com/in/${x.interlocuteur_public_identifier}` : null),
    };
  } else {
    if (!prospect.success) return null;
    const p = await pool.query(
      `select id, photo_maj, coalesce(nullif(concat_ws(' ', prenom, nom), ''), 'Prospect') as nom,
              nullif(concat_ws(' · ', poste, entreprise), '') as sous_titre
         from public.prospects where id = $1`,
      [prospect.data],
    );
    if (!p.rowCount) return null;
    const y = p.rows[0];
    entete = { id: null, prospectId: y.id, nom: y.nom, sousTitre: y.sous_titre, nonLu: false, masquee: false, photo: adressePhoto(y.id, y.photo_maj), lienLinkedIn: null };
  }
  const m = entete.id
    ? await pool.query(
        "select id, sens, texte, envoye_at, lu_le is not null as lu from public.messages where conversation_id = $1 order by envoye_at limit 500",
        [entete.id],
      )
    : { rows: [] };
  // Messages rédigés dans l'outil, encore dans la file (dans cette conversation, ou premiers
  // messages au prospect) : affichés à la suite, avec leur état.
  const enFile = await pool.query(
    `select id, payload->>'texte' as texte, coalesce(depart_estime, executer_apres) as quand, statut
       from public.taches
      where type_action = 'message' and statut in ('en_attente', 'en_cours', 'incertaine')
        and (($1::text is not null and payload->>'conversation_id' = $1::text)
             or ($2::text is not null and payload->>'prospect_id' = $2::text))
      order by ordre`,
    [entete.id, entete.prospectId],
  );
  const etat = { en_attente: "en_file", en_cours: "en_cours", incertaine: "incertain" } as const;
  return {
    ...entete,
    messages: [
      ...m.rows.map((r): MessageFil => ({ id: r.id, sens: r.sens, texte: r.texte, envoyeAt: r.envoye_at, statut: "envoye", lu: r.lu })),
      ...enFile.rows.map(
        (r): MessageFil => ({ id: `file-${r.id}`, sens: "sortant", texte: r.texte, envoyeAt: r.quand, statut: etat[r.statut as keyof typeof etat], lu: false }),
      ),
    ],
  };
}

export async function fil(cle: { conversationId?: unknown; prospectId?: unknown }) {
  await exigerUtilisateur();
  return filDepuis(poolServeur(), cle);
}

// ─── Indicateurs de la liste de prospects ─────────────────────────────────────

export interface StatsProspects {
  total: number;
  parStatut: Record<"en_relation" | "en_attente" | "invitation_recue" | "a_inviter", number>;
  aTraiter: number;
  relancesDues: number;
}

export async function statsProspectsDepuis(pool: Pool): Promise<StatsProspects> {
  const r = await pool.query(
    `select count(*)::int as total,
            count(*) filter (where statut_relation = 'en_relation')::int as en_relation,
            count(*) filter (where statut_relation = 'en_attente')::int as en_attente,
            count(*) filter (where statut_relation = 'invitation_recue')::int as invitation_recue,
            count(*) filter (where statut_relation = 'a_inviter')::int as a_inviter,
            count(*) filter (where prochaine_relance <= (now() at time zone 'Europe/Paris')::date
                             and etape not in (select code from public.etapes where terminale))::int as relances_dues,
            (select count(*) from public.conversations c
              where (select sens from public.messages m where m.conversation_id = c.id order by envoye_at desc limit 1) = 'entrant')::int as a_traiter
       from public.prospects`,
  );
  const x = r.rows[0];
  return {
    total: x.total,
    parStatut: { en_relation: x.en_relation, en_attente: x.en_attente, invitation_recue: x.invitation_recue, a_inviter: x.a_inviter },
    aTraiter: x.a_traiter,
    relancesDues: x.relances_dues,
  };
}

export async function statsProspects() {
  await exigerUtilisateur();
  return statsProspectsDepuis(poolServeur());
}

// ─── Statistiques : entonnoir par étape, activité par jour ───────────────────

export interface EtapeEntonnoir {
  code: string;
  libelle: string;
  valeur: number;
}

/**
 * Entonnoir sur les faits, puis le pipeline posé à la main :
 * prospects, en relation (LinkedIn), contactés (premier message envoyé), ayant répondu (une réponse
 * après le premier envoi), puis chaque étape du pipeline non terminale et la première terminale
 * (« Gagné »). Une étape du pipeline compte les prospects qui l'ont atteinte : étape actuelle, ou
 * plus haute étape franchie d'après le journal. Les autres terminales (Perdu, Pas intéressé) sont
 * des sorties, comptées à part. L'étape « Aucun » (la première) n'est pas une marche de l'entonnoir.
 */
export async function entonnoirDepuis(pool: Pool): Promise<{ etapes: EtapeEntonnoir[]; sorties: EtapeEntonnoir[] }> {
  const faits = await pool.query(
    `select count(*)::int as prospects,
            count(*) filter (where statut_relation = 'en_relation')::int as relation,
            count(*) filter (where premier_envoi_le is not null)::int as contactes,
            count(*) filter (where premier_envoi_le is not null and derniere_reponse_le > premier_envoi_le)::int as repondu
       from public.prospects
      where not demo`,
  );
  const r = await pool.query(
    `with etapes_ordonnees as (
       select code, libelle, ordre, terminale,
              ordre > (select min(ordre) from public.etapes)
                and (not terminale or ordre = (select min(ordre) from public.etapes where terminale)) as dans_entonnoir
         from public.etapes
     ),
     entonnoir as (select code, ordre from etapes_ordonnees where dans_entonnoir),
     atteint as (
       select p.id,
              greatest(
                (select e.ordre from entonnoir e where e.code = p.etape),
                (select max(e.ordre) from public.actions a join entonnoir e on e.code = a.details->>'vers'
                  where a.prospect_id = p.id and a.type = 'changement_etape')
              ) as ordre
         from public.prospects p
        where not p.demo
     )
     select eo.code, eo.libelle, eo.dans_entonnoir,
            case when eo.dans_entonnoir
                 then (select count(*) from atteint where atteint.ordre >= eo.ordre)
                 else (select count(*) from public.prospects p where not p.demo and p.etape = eo.code)
            end::int as valeur
       from etapes_ordonnees eo
      where eo.dans_entonnoir or eo.terminale
      order by eo.ordre`,
  );
  const f = faits.rows[0];
  const ligne = (x: { code: string; libelle: string; valeur: number }) => ({ code: x.code, libelle: x.libelle, valeur: x.valeur });
  return {
    etapes: [
      { code: "prospects", libelle: "Prospects", valeur: f.prospects },
      { code: "relation", libelle: "En relation", valeur: f.relation },
      { code: "contactes", libelle: "Contactés", valeur: f.contactes },
      { code: "repondu", libelle: "Ont répondu", valeur: f.repondu },
      ...r.rows.filter((x) => x.dans_entonnoir).map(ligne),
    ],
    sorties: r.rows.filter((x) => !x.dans_entonnoir).map(ligne),
  };
}

export interface JourActivite {
  jour: string; // AAAA-MM-JJ, heure de Paris
  total: number;
  invitations: number;
  messages: number;
  lectures: number;
}

const jourParis = new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" });

/**
 * Activité de prospection : actions LinkedIn réussies (invitations, messages, lectures de profil)
 * par jour de Paris, sur `semaines` semaines complètes du lundi au jour courant.
 * Les synchronisations de liste sont techniques et ne comptent pas.
 */
export async function activiteDepuis(pool: Pool, maintenant = new Date(), semaines = 26) {
  const fin = jourParis.format(maintenant);
  const d = new Date(`${fin}T00:00:00Z`);
  const lundi = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  const debut = new Date(lundi.getTime() - (semaines - 1) * 7 * 86_400_000).toISOString().slice(0, 10);
  const r = await pool.query(
    `select to_char((created_at at time zone 'Europe/Paris')::date, 'YYYY-MM-DD') as jour,
            count(*)::int as total,
            count(*) filter (where type = 'invitation')::int as invitations,
            count(*) filter (where type = 'message')::int as messages,
            count(*) filter (where type = 'lecture_profil')::int as lectures
       from public.actions
      where sortante and resultat = 'succes' and type in ('invitation', 'message', 'lecture_profil')
        and (created_at at time zone 'Europe/Paris')::date between $1::date and $2::date
      group by 1 order by 1`,
    [debut, fin],
  );
  const jours: JourActivite[] = r.rows;
  return { debut, fin, jours, joursActifs: jours.length };
}

export async function statistiques() {
  await exigerUtilisateur();
  const pool = poolServeur();
  const [entonnoir, activite] = await Promise.all([entonnoirDepuis(pool), activiteDepuis(pool)]);
  return { entonnoir, activite };
}

// ─── Photos de profil ─────────────────────────────────────────────────────────

/** Adresse de la photo servie par l'outil (version dans l'URL : le cache suit les mises à jour). */
export { adressePhoto } from "@/lib/photos";

/** Photo d'un prospect, ou de l'interlocuteur d'une conversation hors CRM (même adresse /api/photos/<id>). */
export async function photoProspect(id: string): Promise<{ contenu: Buffer; type: string } | null> {
  await exigerUtilisateur();
  const r = await poolServeur().query(
    `select contenu, type_mime from public.photos_prospects where prospect_id = $1
     union all
     select contenu, type_mime from public.photos_conversations where conversation_id = $1
     limit 1`,
    [id],
  );
  return r.rowCount ? { contenu: r.rows[0].contenu, type: r.rows[0].type_mime } : null;
}

// ─── Notifications ────────────────────────────────────────────────────────────

// ─── Automatisations (page Workflow) ──────────────────────────────────────────

export async function automatisations() {
  await exigerUtilisateur();
  return automatisationsDepuis(poolServeur());
}

export async function notifications() {
  await exigerUtilisateur();
  return notificationsDepuis(poolServeur());
}
