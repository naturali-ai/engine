beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

jest.setTimeout(120000);
