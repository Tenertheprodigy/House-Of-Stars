-- Include existing and future registered users in announcement attempts.
-- Existing blocks and opt-outs remain authoritative.
create or replace function public.register_telegram_recipient(p_user_id bigint, p_source text, p_eligible boolean default false, p_interaction_at timestamptz default null, p_opt_out boolean default null)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_source not in ('mtproto','supabase','legacy','bot','miniapp') then raise exception 'invalid discovery source'; end if;
  if p_opt_out = false and p_source <> 'bot' then raise exception 'resubscription requires direct interaction'; end if;
  insert into public.telegram_recipients as r (telegram_user_id,private_chat_id,sources,first_interaction_at,last_interaction_at,recovered_at,messaging_eligible,opted_out)
  values (p_user_id,p_user_id,array[p_source],p_interaction_at,p_interaction_at,case when p_source in ('mtproto','legacy') then now() end,(p_eligible or p_source='supabase'),coalesce(p_opt_out,false))
  on conflict (telegram_user_id) do update set
    sources = array(select distinct unnest(r.sources || excluded.sources)),
    first_interaction_at = least(r.first_interaction_at,excluded.first_interaction_at),
    last_interaction_at = greatest(r.last_interaction_at,excluded.last_interaction_at),
    recovered_at = coalesce(r.recovered_at,excluded.recovered_at),
    messaging_eligible = r.messaging_eligible or excluded.messaging_eligible,
    blocked = case when p_source='bot' and p_eligible then false else r.blocked end,
    opted_out = coalesce(p_opt_out,r.opted_out);
end; $$;


do $$
begin
  perform public.register_telegram_recipient(telegram_user_id,'supabase',true)
  from public.users where telegram_user_id is not null;
end; $$;
