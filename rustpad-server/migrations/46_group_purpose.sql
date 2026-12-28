-- Optional shared-group metadata; no existing row, membership or session
-- changes. Legacy group rows and legacy archives default to no purpose.
ALTER TABLE groups ADD COLUMN purpose TEXT NOT NULL DEFAULT ''
    CHECK (length(CAST(purpose AS BLOB)) <= 280
        AND (scope IN ('org','group') OR purpose = ''));
