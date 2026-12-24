import {shouldAttachWebSearch} from '../searchIntent';

describe('shouldAttachWebSearch', () => {
  it('returns false for greetings, small talk, and casual chat in EN/UZ/RU', () => {
    expect(shouldAttachWebSearch("Hello, what's up?")).toBe(false);
    expect(shouldAttachWebSearch("Hey.\nWhat's up")).toBe(false);
    expect(shouldAttachWebSearch('How are you doing today?')).toBe(false);
    expect(shouldAttachWebSearch('Salom, qalaysan?')).toBe(false);
    expect(shouldAttachWebSearch('Nima yangiliklar?')).toBe(false);
    expect(shouldAttachWebSearch('Salom, nima gap?')).toBe(false);
    expect(shouldAttachWebSearch('Привет, как дела?')).toBe(false);
    expect(shouldAttachWebSearch('Thanks for the help!')).toBe(false);
    expect(shouldAttachWebSearch('What do you know about cats?')).toBe(false);
  });

  it('returns false for coding, math, HTML/Canvas building, and general knowledge', () => {
    expect(
      shouldAttachWebSearch('Write a Python function to sort a list'),
    ).toBe(false);
    expect(shouldAttachWebSearch('2 + 2 nechchi?')).toBe(false);
    expect(shouldAttachWebSearch('Build a landing page in HTML')).toBe(false);
    expect(shouldAttachWebSearch('Make a news website in HTML')).toBe(false);
    expect(shouldAttachWebSearch('Menga chiroyli sayt yaratib ber')).toBe(
      false,
    );
    expect(shouldAttachWebSearch('Hozir menga funksiya yozib ber')).toBe(false);
    expect(shouldAttachWebSearch('Menga Python kursi tuzib ber')).toBe(false);
    expect(shouldAttachWebSearch('Write a socket.io chat server')).toBe(false);
    expect(shouldAttachWebSearch("Amir Temur qachon tug'ilgan?")).toBe(false);
  });

  it('returns true for explicit search requests in EN/UZ/RU', () => {
    expect(shouldAttachWebSearch('Search for React Native releases')).toBe(
      true,
    );
    expect(shouldAttachWebSearch('Internetdan Python darslarini qidir')).toBe(
      true,
    );
    expect(shouldAttachWebSearch('Найди новости в интернете')).toBe(true);
    expect(shouldAttachWebSearch('Погугли рецепт плова')).toBe(true);
    expect(shouldAttachWebSearch('Look up the docs on github.com')).toBe(true);
    expect(shouldAttachWebSearch('Check https://example.com/news')).toBe(true);
  });

  it('returns true for live/current data questions in EN/UZ/RU', () => {
    expect(shouldAttachWebSearch("What's the latest news?")).toBe(true);
    expect(shouldAttachWebSearch('Bugun Toshkentda ob-havo qanday?')).toBe(
      true,
    );
    expect(shouldAttachWebSearch('Bugungi yangiliklarni ayt')).toBe(true);
    expect(shouldAttachWebSearch('Какая сегодня погода в Ташкенте?')).toBe(
      true,
    );
    expect(shouldAttachWebSearch('Dollar kursi hozir qancha?')).toBe(true);
    expect(shouldAttachWebSearch('Bitcoin price right now')).toBe(true);
    expect(shouldAttachWebSearch("What's the latest React version?")).toBe(
      true,
    );
    expect(shouldAttachWebSearch('Who won the 2026 World Cup?')).toBe(true);
  });
});
