begin;
do $$
declare c jsonb; b uuid; b2 uuid; n bigint; r jsonb;
begin
  select count(*) into n from public.users;
  perform public.register_telegram_recipient(9000001,'supabase',false);
  perform public.register_telegram_recipient(9000001,'mtproto',true,'2020-01-01');
  perform public.register_telegram_recipient(9000001,'legacy',true,'2021-01-01');
  if (select count(*) from public.telegram_recipients where telegram_user_id=9000001)<>1 then raise exception 'deduplication failed'; end if;
  if (select count(*) from public.users)<>n then raise exception 'recovery created a financial account'; end if;
  r:=public.telegram_recipient_stats();
  if (r->>'overlap')::int<>1 then raise exception 'source overlap missing'; end if;
  perform public.register_telegram_recipient(9000001,'bot',true,now(),true);
  perform public.register_telegram_recipient(9000001,'mtproto',true);
  perform public.register_telegram_recipient(9000001,'bot',true,now());
  if not (select opted_out from public.telegram_recipients where telegram_user_id=9000001) then raise exception 'import or interaction erased opt-out'; end if;
  perform public.register_telegram_recipient(9000001,'bot',true,now(),false);
  perform public.register_telegram_recipient(9000002,'legacy',true);
  perform public.register_telegram_recipient(9000003,'legacy',false);
  insert into public.telegram_broadcasts(owner,admin_chat_id,payload,stage) values('test',9000099,'{"kind":"text","text":"Hello","entities":[],"buttons":[]}', 'preview') returning id into b;
  begin
    perform public.confirm_telegram_broadcast(b,'test',1);
    raise exception 'confirmation without preview accepted';
  exception when raise_exception then if sqlerrm='confirmation without preview accepted' then raise; end if; end;
  update public.telegram_broadcasts set preview_revision=1 where id=b;
  begin
    perform public.confirm_telegram_broadcast(b,'intruder',1);
    raise exception 'foreign owner accepted';
  exception when raise_exception then if sqlerrm='foreign owner accepted' then raise; end if; end;
  perform public.confirm_telegram_broadcast(b,'test',1);
  perform public.confirm_telegram_broadcast(b,'test',1);
  if (select count(*) from public.telegram_broadcast_deliveries where broadcast_id=b)<>2 then raise exception 'snapshot or duplicate confirmation failed'; end if;
  perform public.control_telegram_broadcast(b,'test','pause');
  if public.claim_telegram_delivery() is not null then raise exception 'paused campaign was claimed'; end if;
  perform public.control_telegram_broadcast(b,'test','resume');
  c:=public.claim_telegram_delivery();
  if c is null then raise exception 'no delivery claimed'; end if;
  if public.claim_telegram_delivery() is not null then raise exception 'concurrent claim accepted'; end if;
  perform public.finish_telegram_delivery(b,(c->>'recipient_id')::bigint,gen_random_uuid(),'sent');
  if (select status from public.telegram_broadcast_deliveries where broadcast_id=b and recipient_id=(c->>'recipient_id')::bigint)<>'processing' then raise exception 'wrong worker token accepted'; end if;
  perform public.finish_telegram_delivery(b,(c->>'recipient_id')::bigint,(c->>'token')::uuid,'pending','429',null,30);
  if public.claim_telegram_delivery() is not null then raise exception 'global flood wait ignored'; end if;
  if (select next_send_at from public.telegram_broadcast_throttle)<now()+interval '29 seconds' then raise exception 'retry_after not persisted'; end if;
  update public.telegram_broadcast_throttle set next_send_at=now()-interval '1 second';
  update public.telegram_broadcast_deliveries set next_attempt_at=now()-interval '1 second';
  update public.telegram_recipients set last_sent_at=null;
  c:=public.claim_telegram_delivery();
  if c is null then raise exception 'retry was not claimable'; end if;
  update public.telegram_broadcast_deliveries set claimed_at=now()-interval '2 minutes' where status='processing';
  perform public.claim_telegram_delivery();
  if not exists(select 1 from public.telegram_broadcast_deliveries where broadcast_id=b and status='uncertain') then raise exception 'restart did not mark uncertain'; end if;
  update public.telegram_broadcast_throttle set next_send_at=now()-interval '1 second';
  c:=public.claim_telegram_delivery();
  if c is null then raise exception 'pending recipient lost on restart'; end if;
  perform public.finish_telegram_delivery(b,(c->>'recipient_id')::bigint,(c->>'token')::uuid,'blocked','403');
  if not (select blocked from public.telegram_recipients where telegram_user_id=(c->>'recipient_id')::bigint) then raise exception 'blocked recipient not disabled'; end if;
  perform public.claim_telegram_delivery();
  if (select status from public.telegram_broadcasts where id=b)<>'completed' then raise exception 'completion not persisted'; end if;
  if public.claim_telegram_broadcast_summary() is null then raise exception 'summary missing'; end if;
  if public.claim_telegram_broadcast_summary() is not null then raise exception 'duplicate summary claimed'; end if;
  insert into public.telegram_broadcasts(owner,admin_chat_id,payload,stage,preview_revision) values('test2',9000099,'{}','preview',1) returning id into b2;
  perform public.confirm_telegram_broadcast(b2,'test2',1);
  perform public.control_telegram_broadcast(b2,'test2','cancel');
  if exists(select 1 from public.telegram_broadcast_deliveries where broadcast_id=b2 and status='pending') then raise exception 'cancel left pending work'; end if;
  if has_function_privilege('anon','public.confirm_telegram_broadcast(uuid,text,integer)','execute') then raise exception 'anonymous confirmation possible'; end if;
  if has_table_privilege('authenticated','public.telegram_recipients','select') then raise exception 'recipient registry exposed'; end if;
end $$;
rollback;

-- Registered accounts are eligible without delivery history, but preferences win.
begin;
do $$
declare b uuid; stats jsonb;
begin
  perform public.register_telegram_recipient(9100001,'supabase',false);
  perform public.register_telegram_recipient(9100002,'supabase',false);
  perform public.register_telegram_recipient(9100003,'supabase',false);
  update public.telegram_recipients set blocked=true where telegram_user_id=9100002;
  update public.telegram_recipients set opted_out=true where telegram_user_id=9100003;
  -- Re-registration/backfill must not erase either exclusion.
  perform public.register_telegram_recipient(9100002,'supabase',true);
  perform public.register_telegram_recipient(9100003,'supabase',true);
  stats:=public.telegram_recipient_stats();
  if (stats->>'eligible')::int<>1 or (stats->>'excluded')::int<>2 then
    raise exception 'registered user eligibility or exclusions incorrect';
  end if;
  insert into public.telegram_broadcasts(owner,admin_chat_id,payload,stage,preview_revision)
    values('eligibility-test',9100099,'{}','preview',1) returning id into b;
  perform public.confirm_telegram_broadcast(b,'eligibility-test',1);
  if (select count(*) from public.telegram_broadcast_deliveries where broadcast_id=b)<>1
    or not exists(select 1 from public.telegram_broadcast_deliveries where broadcast_id=b and recipient_id=9100001) then
    raise exception 'registered audience snapshot incorrect';
  end if;
end $$;
rollback;
