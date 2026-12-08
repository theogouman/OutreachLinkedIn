/*
 * Axe « Échange » d'un prospect : déduit des messages et des conversations par la base
 * (migration 20261208000000_echange.sql), jamais saisi. Libellés et pastilles partagés.
 */

export const ETATS_ECHANGE = ["aucun", "a_verifier", "contacte", "a_repondre", "en_discussion"] as const;
export type EtatEchange = (typeof ETATS_ECHANGE)[number];

export const LIBELLES_ECHANGE: Record<EtatEchange, string> = {
  aucun: "Aucun échange",
  a_verifier: "À vérifier",
  contacte: "Contacté, sans réponse",
  a_repondre: "À répondre",
  en_discussion: "En discussion",
};

/** Précision affichée au survol ou dans la fiche. */
export const AIDES_ECHANGE: Record<EtatEchange, string> = {
  aucun: "Aucun message connu avec cette personne",
  a_verifier: "Une conversation existe : son historique sera lu par la synchronisation de la messagerie",
  contacte: "Tu lui as écrit, elle n'a jamais répondu",
  a_repondre: "Le dernier message vient d'elle",
  en_discussion: "Elle a déjà répondu, ton message est le plus récent",
};

/** Pastilles (jetons pastel, variante sombre). */
export const CLASSES_ECHANGE: Record<EtatEchange, string> = {
  aucun: "bg-creux text-encre-2",
  a_verifier: "bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
  contacte: "bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300",
  a_repondre: "bg-accent-doux text-rouge",
  en_discussion: "bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
};

export const estEtatEchange = (v: unknown): v is EtatEchange => typeof v === "string" && (ETATS_ECHANGE as readonly string[]).includes(v);
