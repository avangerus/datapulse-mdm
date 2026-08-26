-- V0064 — SMB/CIFS outbound delivery channel (P3-C1 connector wave).
--
-- Extends the managed push channel types with file-smb: the same subscription → projection →
-- snapshot contract, delivered as CSV/XLSX/NDJSON plus a SHA-256 manifest into a
-- consumer-owned SMB share. Frozen V0058 is not edited; this migration replaces its
-- channel-type check and the save-delivery-channel validation in place.

SET search_path = pg_catalog;

ALTER TABLE mdm_delivery.delivery_channel
  DROP CONSTRAINT delivery_channel_channel_type_check;

ALTER TABLE mdm_delivery.delivery_channel
  ADD CONSTRAINT delivery_channel_channel_type_check
  CHECK (channel_type IN ('jdbc-write', 'file-sftp', 'file-s3', 'file-smb'));

CREATE OR REPLACE FUNCTION mdm_api.save_delivery_channel(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_subscription_id uuid, p_channel_type text, p_transport_config jsonb, p_format text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_id uuid;
  v_format text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_channel_type IS NULL OR p_channel_type NOT IN ('jdbc-write', 'file-sftp', 'file-s3', 'file-smb') THEN
    RAISE EXCEPTION 'channel type must be one of jdbc-write, file-sftp, file-s3, file-smb' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_transport_config) <> 'object' THEN
    RAISE EXCEPTION 'transport config must be an object' USING ERRCODE = '22023';
  END IF;

  v_format := p_format;
  IF v_format IS NULL AND p_channel_type IN ('file-sftp', 'file-s3', 'file-smb') THEN
    v_format := 'ndjson';
  END IF;
  IF v_format IS NOT NULL AND v_format NOT IN ('csv', 'ndjson', 'xlsx') THEN
    RAISE EXCEPTION 'format must be one of csv, ndjson, xlsx' USING ERRCODE = '22023';
  END IF;
  IF p_channel_type = 'jdbc-write' AND v_format IS NOT NULL THEN
    RAISE EXCEPTION 'format is not used for jdbc-write channels' USING ERRCODE = '22023';
  END IF;

  IF p_channel_type = 'jdbc-write' THEN
    IF p_transport_config->>'jdbcUrl' IS NULL OR btrim(p_transport_config->>'jdbcUrl') = ''
       OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
       OR p_transport_config->>'targetTable' IS NULL OR p_transport_config->>'targetTable' !~ '^[a-z_][a-z0-9_]*$' THEN
      RAISE EXCEPTION 'jdbcUrl, username, secretRef and targetTable (simple identifier) are required' USING ERRCODE = '22023';
    END IF;
  ELSIF p_channel_type = 'file-sftp' THEN
    IF p_transport_config->>'host' IS NULL OR btrim(p_transport_config->>'host') = ''
       OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
       OR p_transport_config->>'remotePath' IS NULL OR btrim(p_transport_config->>'remotePath') = '' THEN
      RAISE EXCEPTION 'host, username, secretRef and remotePath are required' USING ERRCODE = '22023';
    END IF;
  ELSIF p_channel_type = 'file-smb' THEN
    IF p_transport_config->>'host' IS NULL OR btrim(p_transport_config->>'host') = ''
       OR p_transport_config->>'share' IS NULL OR btrim(p_transport_config->>'share') = ''
       OR p_transport_config->>'remotePath' IS NULL OR btrim(p_transport_config->>'remotePath') = ''
       OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = '' THEN
      RAISE EXCEPTION 'host, share, remotePath, username and secretRef are required' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF p_transport_config->>'endpoint' IS NULL OR btrim(p_transport_config->>'endpoint') = ''
       OR p_transport_config->>'bucket' IS NULL OR btrim(p_transport_config->>'bucket') = ''
       OR p_transport_config->>'objectKey' IS NULL OR btrim(p_transport_config->>'objectKey') = ''
       OR p_transport_config->>'accessKey' IS NULL OR btrim(p_transport_config->>'accessKey') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = '' THEN
      RAISE EXCEPTION 'endpoint, bucket, objectKey, accessKey and secretRef are required' USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  IF NOT EXISTS (
    SELECT 1 FROM mdm_delivery.delivery_subscription
     WHERE tenant_id = p_tenant_id AND id = p_subscription_id
  ) THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;

  v_hash := mdm_api.idem_hash('save-delivery-channel', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'channelType', p_channel_type,
      'transportConfig', p_transport_config, 'format', v_format, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-delivery-channel', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT id INTO v_id FROM mdm_delivery.delivery_channel
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_id IS NULL THEN
    v_id := gen_random_uuid();
    INSERT INTO mdm_delivery.delivery_channel(
      id, tenant_id, subscription_id, channel_type, transport_config, format, active,
      created_at, created_by, updated_at)
    VALUES (
      v_id, p_tenant_id, p_subscription_id, p_channel_type, p_transport_config, v_format, true,
      transaction_timestamp(), mdm_security.current_actor(), transaction_timestamp());
  ELSE
    UPDATE mdm_delivery.delivery_channel
       SET channel_type = p_channel_type,
           transport_config = p_transport_config,
           format = v_format,
           active = true,
           last_snapshot_id = NULL,
           last_generation = NULL,
           last_status = NULL,
           last_error_code = NULL,
           last_error_message = NULL,
           last_pushed_at = NULL,
           updated_at = transaction_timestamp()
     WHERE tenant_id = p_tenant_id AND id = v_id;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-channel.updated', 'delivery-subscription', p_subscription_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('channelId', v_id, 'channelType', p_channel_type, 'transportKeys', (SELECT coalesce(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(p_transport_config) k), 'format', v_format));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-channel.updated.v1', 'delivery-subscription', p_subscription_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('subscriptionId', p_subscription_id, 'channelId', v_id, 'channelType', p_channel_type));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'save-delivery-channel', v_id);
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.save_delivery_channel(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.save_delivery_channel(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text, text) TO app_runtime;
