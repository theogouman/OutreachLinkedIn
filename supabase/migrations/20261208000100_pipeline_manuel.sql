-- Pipeline commercial manuel (décision du 2026-12-08) : la relation (LinkedIn) et l'échange
-- (messages) sont déduits ; le pipeline ne garde que ce que l'utilisateur décide à la main.
-- Étapes : Aucun, Qualifié, RDV fixé, Gagné, Perdu, Pas intéressé.
-- Les anciennes étapes de prospection (À inviter, Invitation envoyée, À contacter, Premier
-- message, Relances, Répondu) deviennent « Aucun » : ces faits sont portés par les axes
-- Relation et Échange. Le journal garde ses anciens changements d'étape tels quels.

insert into public.etapes (code, libelle, ordre, terminale) values
  ('aucun', 'Aucun', 5, false),
  ('qualifie', 'Qualifié', 75, false)
on conflict (code) do nothing;

update public.prospects
   set etape = 'aucun'
 where etape in ('a_contacter', 'invitation_envoyee', 'connecte', 'premier_message', 'relance_1', 'relance_2', 'repondu');

alter table public.prospects alter column etape set default 'aucun';

delete from public.etapes
 where code in ('a_contacter', 'invitation_envoyee', 'connecte', 'premier_message', 'relance_1', 'relance_2', 'repondu');
