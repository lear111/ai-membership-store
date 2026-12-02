-- Extend the existing creator invariant in one atomic ALTER.
-- No data is written. The ordinary and historical system branches are retained.
ALTER TABLE `Order`
    DROP CHECK `Order_creator_check`,
    ADD CONSTRAINT `Order_creator_check` CHECK (
      (`source` IN ('USER','ADMIN') AND `kind` IN ('INITIAL','ONE_TIME')
       AND `hidden` = false AND `subscriptionId` IS NULL
       AND ((`kind` = 'INITIAL' AND `productTypeSnapshot` = 'SUBSCRIPTION')
         OR (`kind` = 'ONE_TIME' AND `productTypeSnapshot` = 'ONE_TIME'))
       AND ((`source` = 'USER' AND `createdByUserId` IS NOT NULL AND `createdByUserId` = `userId` AND `createdByAdminId` IS NULL)
         OR (`source` = 'ADMIN' AND `createdByAdminId` IS NOT NULL AND `createdByUserId` IS NULL))) OR
      (`source` = 'USER' AND `kind` = 'RENEWAL' AND `hidden` = false
       AND `productTypeSnapshot` = 'SUBSCRIPTION' AND `subscriptionId` IS NOT NULL
       AND `createdByUserId` IS NOT NULL AND `createdByUserId` = `userId`
       AND `createdByAdminId` IS NULL) OR
      (`source` = 'SYSTEM_RENEWAL' AND `kind` = 'RENEWAL' AND `hidden` = true
       AND `productTypeSnapshot` = 'SUBSCRIPTION' AND `subscriptionId` IS NOT NULL
       AND `createdByAdminId` IS NULL AND `createdByUserId` IS NULL)
    );
