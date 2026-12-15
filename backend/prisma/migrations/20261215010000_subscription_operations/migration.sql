-- Preserve all prior orders and cycles. Labels and follow-up are administrator-only.
ALTER TABLE `Subscription`
    ADD COLUMN `adminAlias` VARCHAR(80) NULL,
    ADD COLUMN `followUpStatus` ENUM('PENDING','CONTACTED','DECLINED','INTERESTED') NOT NULL DEFAULT 'PENDING';

-- Append the new enum member to keep existing ordinals. Never backfill old mail.
ALTER TABLE `EmailNotification`
    MODIFY COLUMN `kind` ENUM('ADMIN_ORDER_PAYMENT_CLAIMED','ADMIN_RENEWAL_PAYMENT_CLAIMED','ADMIN_SUBSCRIPTION_EXPIRY_REMINDER','CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER','ADMIN_SUBSCRIPTION_EXPIRY_URGENT') NOT NULL,
    ADD COLUMN `relatedOrderId` VARCHAR(36) NULL;
