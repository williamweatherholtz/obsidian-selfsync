// Intake for 2027-01-01 — their words, my translation, the triage verdict (D0166/D0216).
// Written by `keel record statement` / `keel record story` (D0236): a Statement's text is
// VERBATIM, so it is escaped for the literal and otherwise untouched.
package ProjectIntake20270101 {
    private import EngineElement::*;
    private import EngineIntake::*;
    private import EngineRelationships::*;

    part st022 : Statement {
        :>> id = "9d472b55-038e-4f28-bc65-dea19c95895d";
        :>> title = "Fix all CI failures and bring everything current";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai";
        :>> text = "Fix all, make everything as up to date as possible (not necessarily as asked for).";
        :>> saidBy = "wweatherholtz"; :>> saidAt = "2027-01-01"; :>> channel = StatementChannel::chat;
    }

    part st023 : Statement {
        :>> id = "6fbf4dd4-187b-4fbd-bfff-b330d85ff449";
        :>> title = "Push to main without asking";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai";
        :>> text = "No need to ask - do main.";
        :>> saidBy = "wweatherholtz"; :>> saidAt = "2027-01-01"; :>> channel = StatementChannel::chat;
    }
}
