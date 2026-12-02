-- Stop writers during deployment. Existing deadline-less orders retain their original contract.
ALTER TABLE `Order`
  ADD COLUMN renewalDeadlineAt DATETIME(3) NULL,
  MODIFY fulfillmentStatus ENUM('NOT_STARTED','PROCESSING','COMPLETED','FAILED','CANCELLED','EXPIRED') NOT NULL DEFAULT 'NOT_STARTED',
  ADD CONSTRAINT Order_renewal_deadline_check CHECK (
    (renewalDeadlineAt IS NULL OR (source='USER' AND kind='RENEWAL' AND hidden=FALSE))
    AND (fulfillmentStatus <> 'EXPIRED' OR renewalDeadlineAt IS NOT NULL)),
  DROP CHECK Order_no_payment_required_check,
  ADD CONSTRAINT Order_no_payment_required_check CHECK (
    paymentStatus <> 'NOT_REQUIRED' OR (amountFen=0 AND paidAt IS NULL AND paymentConfirmedAt IS NULL AND
    (fulfillmentStatus IN ('PROCESSING','COMPLETED','CANCELLED') OR (fulfillmentStatus='EXPIRED' AND renewalDeadlineAt IS NOT NULL))));

CREATE TRIGGER Order_require_renewal_deadline BEFORE INSERT ON `Order`
FOR EACH ROW BEGIN
  IF NEW.source='USER' AND NEW.kind='RENEWAL' AND NEW.renewalDeadlineAt IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='RENEWAL_DEADLINE_REQUIRED';
  END IF;
END;

CREATE TRIGGER Order_freeze_renewal_deadline BEFORE UPDATE ON `Order`
FOR EACH ROW BEGIN
  IF NOT (NEW.renewalDeadlineAt <=> OLD.renewalDeadlineAt)
    OR ((OLD.kind='RENEWAL' OR NEW.kind='RENEWAL') AND
       (NEW.kind <> OLD.kind OR NOT (NEW.subscriptionId <=> OLD.subscriptionId) OR NEW.createdAt <> OLD.createdAt)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='RENEWAL_DEADLINE_IMMUTABLE';
  END IF;
END;

ALTER TABLE `OrderRevision` DROP CHECK `OrderRevision_snapshot_check`,
    ADD CONSTRAINT `OrderRevision_snapshot_check` CHECK (
      JSON_SCHEMA_VALID('{"type":"object","required":["snapshotSchemaVersion","order"],"additionalProperties":false,"properties":{"snapshotSchemaVersion":{"type":"integer","enum":[1]},"order":{"type":"object","required":["id","orderNo","userId","productId","productNameSnapshot","termSnapshot","contactEmailSnapshot","subscriptionId","productDescriptionSnapshot","targetIdentifier","cancellationReason","internalNote","createdByAdminId","createdByUserId","billingTimezoneSnapshot","amountFen","version","priceSnapshotFen","servicePeriodCountSnapshot","renewalPriceSnapshotFen","billingRevisionSnapshot","createdAt","updatedAt","paidAt","paymentRecordedAt","paymentConfirmedAt","fulfilledAt","cancelledAt","renewalPeriodStartAt","renewalPeriodEndAt","renewalForPeriodStartAt","billingAnchorSnapshotAt","kind","source","productTypeSnapshot","paymentStatus","fulfillmentStatus","servicePeriodUnitSnapshot","hidden","formSchemaSnapshot","formData"],"additionalProperties":false,"properties":{"id":{"type":"string"},"orderNo":{"type":"string"},"userId":{"type":"string"},"productId":{"type":"string"},"productNameSnapshot":{"type":"string"},"termSnapshot":{"type":"string"},"contactEmailSnapshot":{"type":["string","null"]},"subscriptionId":{"type":["string","null"]},"productDescriptionSnapshot":{"type":["string","null"]},"targetIdentifier":{"type":["string","null"]},"cancellationReason":{"type":["string","null"]},"internalNote":{"type":["string","null"]},"createdByAdminId":{"type":["string","null"]},"createdByUserId":{"type":["string","null"]},"billingTimezoneSnapshot":{"type":["string","null"]},"amountFen":{"type":"integer","minimum":0},"version":{"type":"integer","minimum":1},"priceSnapshotFen":{"type":["integer","null"]},"servicePeriodCountSnapshot":{"type":["integer","null"]},"renewalPriceSnapshotFen":{"type":["integer","null"]},"billingRevisionSnapshot":{"type":["integer","null"]},"createdAt":{"type":"string"},"updatedAt":{"type":"string"},"paidAt":{"type":["string","null"]},"paymentRecordedAt":{"type":["string","null"]},"paymentConfirmedAt":{"type":["string","null"]},"fulfilledAt":{"type":["string","null"]},"cancelledAt":{"type":["string","null"]},"renewalPeriodStartAt":{"type":["string","null"]},"renewalPeriodEndAt":{"type":["string","null"]},"renewalForPeriodStartAt":{"type":["string","null"]},"billingAnchorSnapshotAt":{"type":["string","null"]},"kind":{"type":"string","enum":["INITIAL","RENEWAL","ONE_TIME"]},"source":{"type":"string","enum":["USER","ADMIN","SYSTEM_RENEWAL"]},"productTypeSnapshot":{"type":"string","enum":["SUBSCRIPTION","ONE_TIME"]},"paymentStatus":{"type":"string","enum":["UNPAID","PENDING_VERIFICATION","PAID","REFUND_PENDING","REFUNDED","NOT_REQUIRED"]},"fulfillmentStatus":{"type":"string","enum":["NOT_STARTED","PROCESSING","COMPLETED","FAILED","CANCELLED","EXPIRED"]},"servicePeriodUnitSnapshot":{"type":["string","null"],"enum":["DAY","MONTH","YEAR",null]},"hidden":{"type":"boolean"},"formSchemaSnapshot":{},"formData":{},"renewalDeadlineAt":{"type":["string","null"],"format":"date-time"}}}}}', `snapshotJson`)
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(`snapshotJson`, '$.order.id')) AS BINARY) = CAST(`orderId` AS BINARY)
      AND JSON_EXTRACT(`snapshotJson`, '$.order.version') = `version`
      AND JSON_EXTRACT(`snapshotJson`, '$.snapshotSchemaVersion') = `snapshotSchemaVersion`
    );

-- Old V1 JSON remains readable; new revisions must carry the order's frozen deadline.
CREATE TRIGGER OrderRevision_renewal_deadline_insert BEFORE INSERT ON OrderRevision
FOR EACH ROW FOLLOWS OrderRevision_current_version_insert
BEGIN
  DECLARE deadline DATETIME(3);
  SELECT renewalDeadlineAt INTO deadline FROM `Order` WHERE id=NEW.orderId FOR SHARE;
  IF deadline IS NOT NULL AND NOT (
    JSON_UNQUOTE(JSON_EXTRACT(NEW.snapshotJson, '$.order.renewalDeadlineAt')) <=>
    CONCAT(LEFT(DATE_FORMAT(deadline, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z')
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='REVISION_RENEWAL_DEADLINE_MISMATCH';
  END IF;
END;
