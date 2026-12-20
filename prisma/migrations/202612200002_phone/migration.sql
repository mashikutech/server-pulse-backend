-- AlterTable
ALTER TABLE `User` ADD COLUMN `phone` VARCHAR(16) NULL,
    ADD COLUMN `phoneVerifiedAt` DATETIME(3) NULL,
    ADD COLUMN `phoneVersion` INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `PhoneChallenge` (
    `key` VARCHAR(64) NOT NULL,
    `subject` VARCHAR(64) NOT NULL,
    `digest` VARCHAR(64) NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `expires` DATETIME(3) NOT NULL,

    INDEX `PhoneChallenge_expires_idx`(`expires`),
    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `User_phone_key` ON `User`(`phone`);

