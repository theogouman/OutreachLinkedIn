/*
 * Listes de travail de la page Prospects : ce qu'il y a à faire aujourd'hui, déduit des trois axes
 * (relation LinkedIn, échange, pipeline manuel). Un prospect fermé (Gagné, Perdu, Pas intéressé)
 * n'est dans aucune liste d'action.
 *   - À inviter : jamais invité ;
 *   - À contacter : en relation, aucun échange connu ;
 *   - À répondre : le dernier message vient de la personne ;
 *   - À relancer : contacté sans réponse, dernier envoi il y a 7 jours ou plus, 2 relances au plus ;
 *   - En cours : Qualifié ou RDV fixé.
 * Même règle en local (`correspondTravail`) et en SQL (`PREDICAT_TRAVAIL_SQL`), vérifiée par
 * tests/db/filtres.test.ts.
 */

export const LISTES_TRAVAIL = ["a_inviter", "a_contacter", "a_repondre", "a_relancer", "en_cours"] as const;
export type ListeTravail = (typeof LISTES_TRAVAIL)[number];

export const LIBELLES_TRAVAIL: Record<ListeTravail, string> = {
  a_inviter: "À inviter",
  a_contacter: "À contacter",
  a_repondre: "À répondre",
  a_relancer: "À relancer",
  en_cours: "En cours",
};

export const AIDES_TRAVAIL: Record<ListeTravail, string> = {
  a_inviter: "Jamais invités sur LinkedIn",
  a_contacter: "En relation, aucun échange connu",
  a_repondre: "Leur dernier message attend ta réponse",
  a_relancer: "Contactés sans réponse depuis 7 jours, 2 relances au plus",
  en_cours: "Qualifiés ou RDV fixé",
};

/** Étapes du pipeline qui ferment le dossier : plus aucune action proposée. */
export const ETAPES_FERMEES = ["gagne", "perdu", "pas_interesse"] as const;
/** Étapes du pipeline « en cours ». */
export const ETAPES_EN_COURS = ["qualifie", "rdv_fixe"] as const;
/** Délai avant de relancer, en jours. */
export const DELAI_RELANCE_JOURS = 7;
/** Envois sans réponse au-delà desquels on ne relance plus : le premier message et 2 relances. */
export const ENVOIS_MAX = 3;

/** Dernier jour d'envoi (AAAA-MM-JJ, Paris) qui rend une relance due `aujourdhui`. */
export function seuilRelance(aujourdhui: string): string {
  const d = new Date(`${aujourdhui}T00:00:00Z`);
  return new Date(d.getTime() - DELAI_RELANCE_JOURS * 86_400_000).toISOString().slice(0, 10);
}

/** Jour de Paris (AAAA-MM-JJ). */
export function jourParis(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(d);
}

export interface ProspectTravail {
  statutRelation: string;
  etape: string;
  echange: string;
  dernierEnvoiLe: string | null;
  envoisSansReponse: number;
}

export function correspondTravail(p: ProspectTravail, liste: ListeTravail, aujourdhui: string): boolean {
  const ouvert = !(ETAPES_FERMEES as readonly string[]).includes(p.etape);
  switch (liste) {
    case "a_inviter":
      return ouvert && p.statutRelation === "a_inviter";
    case "a_contacter":
      return ouvert && p.statutRelation === "en_relation" && p.echange === "aucun";
    case "a_repondre":
      return ouvert && p.echange === "a_repondre";
    case "a_relancer":
      return (
        ouvert &&
        p.echange === "contacte" &&
        p.dernierEnvoiLe !== null &&
        p.dernierEnvoiLe <= seuilRelance(aujourdhui) &&
        p.envoisSansReponse < ENVOIS_MAX
      );
    case "en_cours":
      return (ETAPES_EN_COURS as readonly string[]).includes(p.etape);
  }
}

/**
 * Même règle en SQL, sur les colonnes `statut_relation`, `etape`, `echange`, `envoi_le` (jour de
 * Paris du dernier envoi, texte AAAA-MM-JJ) et `envois_sans_reponse`. `liste` : expression SQL
 * constante de la liste (paramètre ou colonne) ; `n` : numéro du premier des paramètres de
 * `parametresTravail` (étapes fermées, étapes en cours, seuil de relance, envois maximum).
 * Fragment constant : aucune valeur n'y est collée.
 */
export function predicatTravailSql(liste: string, n: number): string {
  const [fermees, enCours, seuil, max] = [n, n + 1, n + 2, n + 3].map((i) => `$${i}`);
  const ouvert = `etape <> all(${fermees}::text[])`;
  return `(case ${liste}
      when 'a_inviter' then ${ouvert} and statut_relation::text = 'a_inviter'
      when 'a_contacter' then ${ouvert} and statut_relation::text = 'en_relation' and echange = 'aucun'
      when 'a_repondre' then ${ouvert} and echange = 'a_repondre'
      when 'a_relancer' then ${ouvert} and echange = 'contacte' and coalesce(envoi_le <= ${seuil}::text, false)
                             and envois_sans_reponse < ${max}::int
      when 'en_cours' then etape = any(${enCours}::text[])
      else false end)`;
}

/** Valeurs des paramètres de `predicatTravailSql`, dans l'ordre. */
export function parametresTravail(aujourdhui: string) {
  return [[...ETAPES_FERMEES], [...ETAPES_EN_COURS], seuilRelance(aujourdhui), ENVOIS_MAX] as const;
}
