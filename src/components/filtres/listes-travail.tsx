"use client";

import { AIDES_TRAVAIL, LIBELLES_TRAVAIL, LISTES_TRAVAIL, type ListeTravail } from "@/lib/filtres/travail";

/**
 * Listes de travail de la page Prospects (À inviter, À contacter, À répondre, À relancer, En cours) :
 * une pastille par liste avec son nombre de prospects ; un clic l'applique (cumulable avec la
 * recherche et le panneau « Filtres »), un second clic la retire. Défile en largeur sur téléphone.
 */
export function ListesTravail({
  active,
  comptes,
  changer,
}: {
  active: ListeTravail | undefined;
  comptes: Record<ListeTravail, number> | null;
  changer: (liste: ListeTravail | undefined) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Listes de travail"
      className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden"
    >
      {LISTES_TRAVAIL.map((liste) => {
        const choisie = active === liste;
        return (
          <button
            key={liste}
            type="button"
            aria-pressed={choisie}
            title={AIDES_TRAVAIL[liste]}
            onClick={() => changer(choisie ? undefined : liste)}
            className={`inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-3.5 caption-4 ring-1 ring-inset transition-colors ${
              choisie ? "bg-accent-doux text-rouge ring-accent/30" : "bg-carte text-encre-2 ring-trait hover:bg-creux"
            }`}
          >
            {LIBELLES_TRAVAIL[liste]}
            {comptes && <span className={`tabular-nums ${choisie ? "text-rouge" : "text-encre-3"}`}>{comptes[liste]}</span>}
          </button>
        );
      })}
    </div>
  );
}
