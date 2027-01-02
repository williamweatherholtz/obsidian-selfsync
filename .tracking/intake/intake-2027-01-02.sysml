// Intake for 2027-01-02 — their words, my translation, the triage verdict (D0166/D0216).
// Written by `keel record statement` / `keel record story` (D0236): a Statement's text is
// VERBATIM, so it is escaped for the literal and otherwise untouched.
package ProjectIntake20270102 {
    private import EngineElement::*;
    private import EngineIntake::*;
    private import EngineRelationships::*;

    part st032 : Statement {
        :>> id = "b4f7562c-ad45-4345-a6d6-7b8f8a7d6f95";
        :>> title = "Accept D0125 and D0126; tests must be conclusive; raise a keel issue";
        :>> createdAt = "2027-01-02"; :>> createdBy = "ai";
        :>> text = "Accept both, push the keel fix, prepare the summary. And our tests should be scoped sufficiently such that they're conclusive. If keel wasn't, raise an issue (right?)";
        :>> saidBy = "wweatherholtz"; :>> saidAt = "2027-01-02"; :>> channel = StatementChannel::chat;
    }

    part st033 : Statement {
        :>> id = "e93fffae-a099-4729-a2ee-8d71ef4da851";
        :>> title = "Accept every waiting item as it stands";
        :>> createdAt = "2027-01-02"; :>> createdBy = "ai";
        :>> text = "Accept all. Let's pay off this debt, and I'm fine with things as they are now";
        :>> saidBy = "wweatherholtz"; :>> saidAt = "2027-01-02"; :>> channel = StatementChannel::chat;
    }
}
