CREATE TABLE `EmailNotification` (
  `id` VARCHAR(36) NOT NULL,
  `kind` ENUM('ADMIN_ORDER_PAYMENT_CLAIMED','ADMIN_RENEWAL_PAYMENT_CLAIMED','ADMIN_SUBSCRIPTION_EXPIRY_REMINDER','CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER') NOT NULL,
  `referenceId` VARCHAR(36) NOT NULL,
  `cycle` VARCHAR(64) NOT NULL DEFAULT '',
  `recipientId` VARCHAR(36) NOT NULL,
  `status` ENUM('PENDING','SENDING','ACCEPTED','FAILED','UNKNOWN','SKIPPED') NOT NULL DEFAULT 'PENDING',
  `attempts` INTEGER NOT NULL DEFAULT 0,
  `availableAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `startedAt` DATETIME(3) NULL,
  `acceptedAt` DATETIME(3) NULL,
  `providerMessageId` VARCHAR(128) NULL,
  `lastError` VARCHAR(32) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `EmailNotification_kind_referenceId_cycle_recipientId_key` (`kind`,`referenceId`,`cycle`,`recipientId`),
  INDEX `EmailNotification_status_availableAt_id_idx` (`status`,`availableAt`,`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
