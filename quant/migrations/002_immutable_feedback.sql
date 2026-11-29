CREATE TRIGGER predictions_no_update BEFORE UPDATE ON predictions BEGIN
    SELECT RAISE(ABORT, 'Forecast records are immutable');
END;

CREATE TRIGGER predictions_no_delete BEFORE DELETE ON predictions BEGIN
    SELECT RAISE(ABORT, 'Forecast records are immutable');
END;

CREATE TRIGGER outcomes_no_update BEFORE UPDATE ON outcomes BEGIN
    SELECT RAISE(ABORT, 'Outcome records are immutable');
END;

CREATE TRIGGER outcomes_no_delete BEFORE DELETE ON outcomes BEGIN
    SELECT RAISE(ABORT, 'Outcome records are immutable');
END;
