-- CreateTable
CREATE TABLE `Metric` (
    `serverId` VARCHAR(191) NOT NULL,
    `minute` DATETIME(3) NOT NULL,
    `sampledAt` DATETIME(3) NOT NULL,
    `host` JSON NOT NULL,
    `processes` JSON NOT NULL,

    INDEX `Metric_minute_idx`(`minute`),
    PRIMARY KEY (`serverId`, `minute`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Metric` ADD CONSTRAINT `Metric_serverId_fkey` FOREIGN KEY (`serverId`) REFERENCES `Server`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

