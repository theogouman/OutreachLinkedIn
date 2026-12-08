-- Axe « Échange » : où en est la conversation avec chaque prospect, toujours déduit des faits
-- (messages envoyés et reçus, actions « message » réussies, conversations connues), jamais saisi.
--   aucun          : aucun échange connu ;
--   a_verifier     : une conversation existe mais son historique n'est pas encore lu (synchronisation) ;
--   contacte       : messages envoyés, jamais de réponse ;
--   a_repondre     : le dernier message vient de la personne ;
--   en_discussion  : elle a déjà répondu, notre message est le plus récent.
-- Maintenu par des déclencheurs (messages, conversations, actions) : aucun chemin d'écriture ne
-- peut l'oublier.

alter table public.prospects
  add column premier_envoi_le timestamptz,
  add column dernier_envoi_le timestamptz,
  add column derniere_reponse_le timestamptz,
  add column envois_sans_reponse integer not null default 0,
  add column echange text not null default 'aucun'
    check (echange in ('aucun', 'a_verifier', 'contacte', 'a_repondre', 'en_discussion'));

create index prospects_echange_idx on public.prospects (echange);

create or replace function private.recalculer_echange(ids uuid[]) returns void
language sql security definer set search_path = '' as $$
  with faits as (
    select p.id,
      (select min(x.t) from (
         select min(m.envoye_at) as t from public.messages m join public.conversations c on c.id = m.conversation_id
          where c.prospect_id = p.id and m.sens = 'sortant'
         union all
         select min(a.created_at) from public.actions a
          where a.prospect_id = p.id and a.type = 'message' and a.sortante and a.resultat = 'succes') x) as premier_envoi,
      (select max(x.t) from (
         select max(m.envoye_at) as t from public.messages m join public.conversations c on c.id = m.conversation_id
          where c.prospect_id = p.id and m.sens = 'sortant'
         union all
         select max(a.created_at) from public.actions a
          where a.prospect_id = p.id and a.type = 'message' and a.sortante and a.resultat = 'succes') x) as dernier_envoi,
      (select max(m.envoye_at) from public.messages m join public.conversations c on c.id = m.conversation_id
        where c.prospect_id = p.id and m.sens = 'entrant') as derniere_reponse,
      exists (select 1 from public.conversations c
               where c.prospect_id = p.id and c.unipile_chat_id is not null and c.messages_synchro_le is null
                 and not exists (select 1 from public.messages m where m.conversation_id = c.id)) as non_lue
      from public.prospects p
     where p.id = any(ids)
  ), calcul as (
    select f.*,
      -- Envois depuis la dernière réponse (messages connus ; à défaut, actions « message » réussies).
      greatest(
        (select count(*) from public.messages m join public.conversations c on c.id = m.conversation_id
          where c.prospect_id = f.id and m.sens = 'sortant' and m.envoye_at > coalesce(f.derniere_reponse, '-infinity')),
        (select count(*) from public.actions a
          where a.prospect_id = f.id and a.type = 'message' and a.sortante and a.resultat = 'succes'
            and a.created_at > coalesce(f.derniere_reponse, '-infinity')))::int as sans_reponse,
      case
        when f.dernier_envoi is null and f.derniere_reponse is null then case when f.non_lue then 'a_verifier' else 'aucun' end
        when f.derniere_reponse is not null and (f.dernier_envoi is null or f.derniere_reponse > f.dernier_envoi) then 'a_repondre'
        when f.derniere_reponse is null then 'contacte'
        else 'en_discussion'
      end as etat
      from faits f
  )
  update public.prospects p
     set premier_envoi_le = k.premier_envoi, dernier_envoi_le = k.dernier_envoi, derniere_reponse_le = k.derniere_reponse,
         envois_sans_reponse = k.sans_reponse, echange = k.etat
    from calcul k
   where p.id = k.id
     and (p.premier_envoi_le, p.dernier_envoi_le, p.derniere_reponse_le, p.envois_sans_reponse, p.echange)
         is distinct from (k.premier_envoi, k.dernier_envoi, k.derniere_reponse, k.sans_reponse, k.etat);
$$;

revoke all on function private.recalculer_echange(uuid[]) from public;

-- Déclencheurs par instruction (tables de transition) : un lot de messages = un seul recalcul.
create or replace function private.echange_apres_messages() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op in ('INSERT', 'UPDATE') then
    perform private.recalculer_echange(array(
      select distinct c.prospect_id from nouveaux n join public.conversations c on c.id = n.conversation_id where c.prospect_id is not null));
  end if;
  if tg_op in ('DELETE', 'UPDATE') then
    perform private.recalculer_echange(array(
      select distinct c.prospect_id from anciens o join public.conversations c on c.id = o.conversation_id where c.prospect_id is not null));
  end if;
  return null;
end $$;

create or replace function private.echange_apres_conversations() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op in ('INSERT', 'UPDATE') then
    perform private.recalculer_echange(array(select distinct prospect_id from nouveaux where prospect_id is not null));
  end if;
  if tg_op in ('DELETE', 'UPDATE') then
    perform private.recalculer_echange(array(select distinct prospect_id from anciens where prospect_id is not null));
  end if;
  return null;
end $$;

create or replace function private.echange_apres_actions() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.recalculer_echange(array(
    select distinct prospect_id from nouveaux where prospect_id is not null and type = 'message' and sortante));
  return null;
end $$;

revoke all on function private.echange_apres_messages() from public;
revoke all on function private.echange_apres_conversations() from public;
revoke all on function private.echange_apres_actions() from public;

create trigger echange_messages_ins after insert on public.messages
  referencing new table as nouveaux for each statement execute function private.echange_apres_messages();
create trigger echange_messages_maj after update on public.messages
  referencing old table as anciens new table as nouveaux for each statement execute function private.echange_apres_messages();
create trigger echange_messages_sup after delete on public.messages
  referencing old table as anciens for each statement execute function private.echange_apres_messages();

create trigger echange_conversations_ins after insert on public.conversations
  referencing new table as nouveaux for each statement execute function private.echange_apres_conversations();
create trigger echange_conversations_maj after update on public.conversations
  referencing old table as anciens new table as nouveaux for each statement execute function private.echange_apres_conversations();
create trigger echange_conversations_sup after delete on public.conversations
  referencing old table as anciens for each statement execute function private.echange_apres_conversations();

create trigger echange_actions_ins after insert on public.actions
  referencing new table as nouveaux for each statement execute function private.echange_apres_actions();
create trigger echange_actions_maj after update on public.actions
  referencing new table as nouveaux for each statement execute function private.echange_apres_actions();

-- Reprise de l'existant.
select private.recalculer_echange(array(select id from public.prospects));
