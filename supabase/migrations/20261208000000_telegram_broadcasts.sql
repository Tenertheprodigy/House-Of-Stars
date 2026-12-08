-- Separate from financial accounts. Only the service role can access these tables.
create table public.telegram_recipients (
  telegram_user_id bigint primary key check (telegram_user_id between 1 and 4503599627370495),
  private_chat_id bigint not null unique check (private_chat_id = telegram_user_id),
  sources text[] not null default '{}',
  first_interaction_at timestamptz,
  last_interaction_at timestamptz,
  recovered_at timestamptz,
  messaging_eligible boolean not null default false,
  blocked boolean not null default false,
  opted_out boolean not null default false,
  last_delivery_result text,
  last_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create table public.telegram_broadcasts (
  id uuid primary key default gen_random_uuid(),
  owner text not null,
  admin_chat_id bigint not null check (admin_chat_id > 0),
  status text not null default 'draft' check (status in ('draft','queued','running','paused','cancelled','completed')),
  stage text not null default 'content' check (stage in ('content','buttons','preview')),
  payload jsonb,
  revision integer not null default 1,
  preview_revision integer,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  summary_claimed_at timestamptz,
  summary_status text not null default 'pending' check (summary_status in ('pending','sending','sent','uncertain'))
);
create unique index telegram_broadcast_one_draft on public.telegram_broadcasts(owner) where status='draft';
create table public.telegram_broadcast_deliveries (
  broadcast_id uuid not null references public.telegram_broadcasts(id),
  recipient_id bigint not null references public.telegram_recipients(telegram_user_id),
  status text not null default 'pending' check (status in ('pending','processing','sent','failed','blocked','skipped','uncertain')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  claim_token uuid,
  telegram_message_id bigint,
  result_code text,
  finished_at timestamptz,
  primary key (broadcast_id, recipient_id)
);
create index telegram_broadcast_pending on public.telegram_broadcast_deliveries(next_attempt_at) where status='pending';
create table public.telegram_broadcast_throttle (
  id boolean primary key default true check(id),
  next_send_at timestamptz not null default now()
);
insert into public.telegram_broadcast_throttle(id) values (true);

alter table public.telegram_recipients enable row level security;
alter table public.telegram_broadcasts enable row level security;
alter table public.telegram_broadcast_deliveries enable row level security;
alter table public.telegram_broadcast_throttle enable row level security;
revoke all on public.telegram_recipients, public.telegram_broadcasts, public.telegram_broadcast_deliveries, public.telegram_broadcast_throttle from public, anon, authenticated;
grant all on public.telegram_recipients, public.telegram_broadcasts, public.telegram_broadcast_deliveries, public.telegram_broadcast_throttle to service_role;

create function public.register_telegram_recipient(p_user_id bigint, p_source text, p_eligible boolean default false, p_interaction_at timestamptz default null, p_opt_out boolean default null)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_source not in ('mtproto','supabase','legacy','bot','miniapp') then raise exception 'invalid discovery source'; end if;
  if p_opt_out = false and p_source <> 'bot' then raise exception 'resubscription requires direct interaction'; end if;
  insert into public.telegram_recipients as r (telegram_user_id,private_chat_id,sources,first_interaction_at,last_interaction_at,recovered_at,messaging_eligible,opted_out)
  values (p_user_id,p_user_id,array[p_source],p_interaction_at,p_interaction_at,case when p_source in ('mtproto','legacy') then now() end,p_eligible,coalesce(p_opt_out,false))
  on conflict (telegram_user_id) do update set
    sources = array(select distinct unnest(r.sources || excluded.sources)),
    first_interaction_at = least(r.first_interaction_at,excluded.first_interaction_at),
    last_interaction_at = greatest(r.last_interaction_at,excluded.last_interaction_at),
    recovered_at = coalesce(r.recovered_at,excluded.recovered_at),
    messaging_eligible = r.messaging_eligible or excluded.messaging_eligible,
    blocked = case when p_source='bot' and p_eligible then false else r.blocked end,
    opted_out = coalesce(p_opt_out,r.opted_out);
end; $$;

-- Being in the financial users table alone does not prove permission to DM.
insert into public.telegram_recipients(telegram_user_id,private_chat_id,sources)
select telegram_user_id,telegram_user_id,array['supabase'] from public.users where telegram_user_id is not null;
-- Successful historical order notifications prove an existing private DM route.
-- Do not treat a Mini App login or an order record by itself as permission.
update public.telegram_recipients r set messaging_eligible=true
where exists(select 1 from public.users u join public.orders o on o.user_id=u.id
 join public.notification_delivery d on d.order_id=o.id
 where u.telegram_user_id=r.telegram_user_id and d.status='sent' and d.telegram_message_id is not null);
create function public.track_telegram_account() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.telegram_user_id is not null then perform public.register_telegram_recipient(new.telegram_user_id,'supabase',false); end if;
  return new;
end; $$;
create trigger telegram_account_registry after insert or update of telegram_user_id on public.users for each row execute function public.track_telegram_account();

create function public.telegram_recipient_stats() returns jsonb language sql stable security definer set search_path='' as $$
select jsonb_build_object(
 'total',count(*), 'eligible',count(*) filter(where messaging_eligible and not blocked and not opted_out),
 'existing',count(*) filter(where 'supabase'=any(sources)),
 'historical',count(*) filter(where 'mtproto'=any(sources) or 'legacy'=any(sources)),
 'mtproto',count(*) filter(where 'mtproto'=any(sources)),
 'legacy',count(*) filter(where 'legacy'=any(sources)),
 'overlap',count(*) filter(where 'supabase'=any(sources) and ('mtproto'=any(sources) or 'legacy'=any(sources))),
 'excluded',count(*) filter(where not messaging_eligible or blocked or opted_out),
 'opted_out',count(*) filter(where opted_out), 'blocked',count(*) filter(where blocked)
) from public.telegram_recipients;
$$;

create function public.confirm_telegram_broadcast(p_id uuid,p_owner text,p_revision integer) returns text language plpgsql security definer set search_path='' as $$
declare b public.telegram_broadcasts;
begin
 select * into b from public.telegram_broadcasts where id=p_id and owner=p_owner for update;
 if not found then raise exception 'broadcast not found'; end if;
 if b.status <> 'draft' then return b.status; end if;
 if b.payload is null or b.revision<>p_revision or b.preview_revision is distinct from b.revision or b.stage<>'preview' then raise exception 'preview the current revision first'; end if;
 insert into public.telegram_broadcast_deliveries(broadcast_id,recipient_id)
 select b.id,telegram_user_id from public.telegram_recipients where messaging_eligible and not blocked and not opted_out
 on conflict do nothing;
 update public.telegram_broadcasts set status='queued',started_at=now() where id=b.id;
 return 'queued';
end; $$;

create function public.control_telegram_broadcast(p_id uuid,p_owner text,p_action text) returns void language plpgsql security definer set search_path='' as $$
declare b public.telegram_broadcasts;
begin
 perform 1 from public.telegram_broadcast_throttle where id=true for update;
 select * into b from public.telegram_broadcasts where id=p_id and owner=p_owner for update;
 if not found then raise exception 'broadcast not found'; end if;
 if p_action='cancel' and b.status not in ('completed','cancelled') then
   update public.telegram_broadcasts set status='cancelled',finished_at=now() where id=b.id;
   update public.telegram_broadcast_deliveries set status='skipped',result_code='cancelled',finished_at=now() where broadcast_id=b.id and status='pending';
 elsif p_action='pause' and b.status in ('queued','running') then
   update public.telegram_broadcasts set status='paused' where id=b.id;
 elsif p_action='resume' and b.status='paused' then
   update public.telegram_broadcasts set status='queued' where id=b.id;
 end if;
end; $$;

-- One in-flight broadcast request globally. Expired requests are uncertain, never re-sent.
create function public.claim_telegram_delivery(p_rate numeric default 20) returns jsonb language plpgsql security definer set search_path='' as $$
declare d public.telegram_broadcast_deliveries; b public.telegram_broadcasts; token uuid; gate timestamptz;
begin
 select next_send_at into gate from public.telegram_broadcast_throttle where id=true for update;
 update public.telegram_broadcasts set summary_status='uncertain' where summary_status='sending' and summary_claimed_at<now()-interval '60 seconds';
 update public.telegram_broadcast_deliveries set status='uncertain',result_code='worker_lost',finished_at=now()
 where status='processing' and claimed_at<now()-interval '60 seconds';
 update public.telegram_broadcasts b1 set status='completed',finished_at=now()
 where status in ('queued','running') and not exists(select 1 from public.telegram_broadcast_deliveries d1 where d1.broadcast_id=b1.id and d1.status in ('pending','processing'));
 if gate>clock_timestamp() or exists(select 1 from public.telegram_broadcast_deliveries where status='processing') then return null; end if;
 select d1.* into d from public.telegram_broadcast_deliveries d1 join public.telegram_broadcasts b1 on b1.id=d1.broadcast_id
 where d1.status='pending' and d1.next_attempt_at<=now() and b1.status in ('queued','running')
 order by d1.next_attempt_at,b1.created_at limit 1 for update of d1 skip locked;
 if not found then return null; end if;
 select * into b from public.telegram_broadcasts where id=d.broadcast_id for update;
 if b.status not in ('queued','running') then return null; end if;
 if not exists(select 1 from public.telegram_recipients where telegram_user_id=d.recipient_id and messaging_eligible and not blocked and not opted_out) then
   update public.telegram_broadcast_deliveries set status='skipped',result_code='ineligible',finished_at=now() where broadcast_id=d.broadcast_id and recipient_id=d.recipient_id;
   return null;
 end if;
 if exists(select 1 from public.telegram_recipients where telegram_user_id=d.recipient_id and last_sent_at>now()-interval '1 second') then
   update public.telegram_broadcast_deliveries set next_attempt_at=now()+interval '1 second' where broadcast_id=d.broadcast_id and recipient_id=d.recipient_id;
   return null;
 end if;
 token:=gen_random_uuid();
 update public.telegram_broadcast_throttle set next_send_at=clock_timestamp()+make_interval(secs=>1.0/greatest(1,least(coalesce(p_rate,20),20))) where id=true;
 update public.telegram_broadcast_deliveries set status='processing',attempts=attempts+1,claimed_at=now(),claim_token=token where broadcast_id=d.broadcast_id and recipient_id=d.recipient_id;
 update public.telegram_recipients set last_sent_at=now() where telegram_user_id=d.recipient_id;
 update public.telegram_broadcasts set status='running' where id=b.id;
 return jsonb_build_object('broadcast_id',b.id,'recipient_id',d.recipient_id,'payload',b.payload,'token',token,'attempts',d.attempts+1);
end; $$;

create function public.finish_telegram_delivery(p_broadcast uuid,p_recipient bigint,p_token uuid,p_status text,p_code text default null,p_message_id bigint default null,p_retry_after integer default 0)
returns void language plpgsql security definer set search_path='' as $$
declare d public.telegram_broadcast_deliveries; final_status text;
begin
 -- Same lock order as claim; serializes global retry_after updates.
 perform 1 from public.telegram_broadcast_throttle where id=true for update;
 select * into d from public.telegram_broadcast_deliveries where broadcast_id=p_broadcast and recipient_id=p_recipient and claim_token=p_token and status='processing' for update;
 if not found then return; end if;
 if p_status not in ('sent','pending','blocked','failed','uncertain','skipped') then raise exception 'invalid delivery result'; end if;
 final_status:=case when p_status='pending' and d.attempts>=5 then 'failed' else p_status end;
 if final_status='pending' and exists(select 1 from public.telegram_broadcasts where id=p_broadcast and status='cancelled') then final_status:='skipped'; end if;
 update public.telegram_broadcast_deliveries set status=final_status,result_code=p_code,telegram_message_id=p_message_id,
 next_attempt_at=now()+make_interval(secs=>greatest(p_retry_after,1)),finished_at=case when final_status<>'pending' then now() end
 where broadcast_id=p_broadcast and recipient_id=p_recipient;
 update public.telegram_recipients set last_delivery_result=final_status,blocked=blocked or final_status='blocked' where telegram_user_id=p_recipient;
 if p_code='429' then update public.telegram_broadcast_throttle set next_send_at=greatest(next_send_at,now()+make_interval(secs=>greatest(1,p_retry_after))) where id=true; end if;
end; $$;

create function public.telegram_broadcast_report(p_id uuid) returns jsonb language sql stable security definer set search_path='' as $$
select jsonb_build_object('total',count(*),'sent',count(*) filter(where status='sent'), 'pending',count(*) filter(where status in ('pending','processing')),
'failed',count(*) filter(where status='failed'),'blocked',count(*) filter(where status='blocked'),'skipped',count(*) filter(where status='skipped'),'uncertain',count(*) filter(where status='uncertain'))
from public.telegram_broadcast_deliveries where broadcast_id=p_id;
$$;

create function public.claim_telegram_broadcast_summary() returns jsonb language plpgsql security definer set search_path='' as $$
declare b public.telegram_broadcasts;
begin
 select * into b from public.telegram_broadcasts b1 where status in ('completed','cancelled') and summary_status='pending'
 and not exists(select 1 from public.telegram_broadcast_deliveries where broadcast_id=b1.id and status='processing')
 order by finished_at limit 1 for update skip locked;
 if not found then return null; end if;
 update public.telegram_broadcasts set summary_status='sending',summary_claimed_at=now() where id=b.id;
 return jsonb_build_object('id',b.id,'chat_id',b.admin_chat_id,'status',b.status,'started_at',b.started_at,'finished_at',b.finished_at,'report',public.telegram_broadcast_report(b.id));
end; $$;

-- Explicit function grants; SECURITY DEFINER functions must not be public RPCs.
do $$ declare f record; begin
 for f in select oid::regprocedure as signature from pg_proc where pronamespace='public'::regnamespace and proname in (
 'register_telegram_recipient','track_telegram_account','telegram_recipient_stats','confirm_telegram_broadcast','control_telegram_broadcast',
 'claim_telegram_delivery','finish_telegram_delivery','telegram_broadcast_report','claim_telegram_broadcast_summary') loop
 execute format('revoke all on function %s from public, anon, authenticated',f.signature);
 execute format('grant execute on function %s to service_role',f.signature);
 end loop;
end $$;
